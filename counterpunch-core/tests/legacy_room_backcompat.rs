#![cfg(all(feature = "ydoc", feature = "compiler"))]

use std::fs;
use std::path::PathBuf;

use counterpunch_core::compile::{compile_materialized_font, CompileRequest};
use counterpunch_core::ydoc::{encode_ydoc_state, CloudRoomState};
use serde_json::Value as JsonValue;

fn fixtures_dir() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../webapp/tests/fixtures/legacy-rooms")
}

fn decode_base64(input: &str) -> Vec<u8> {
    let mut out = Vec::with_capacity((input.len() * 3) / 4);
    let mut buf: u32 = 0;
    let mut bits: u32 = 0;
    for b in input.bytes() {
        let val = match b {
            b'A'..=b'Z' => (b - b'A') as u32,
            b'a'..=b'z' => (b - b'a' + 26) as u32,
            b'0'..=b'9' => (b - b'0' + 52) as u32,
            b'+' => 62,
            b'/' => 63,
            b'=' | b'\n' | b'\r' | b' ' | b'\t' => continue,
            other => panic!("unexpected base64 byte: {other}"),
        };
        buf = (buf << 6) | val;
        bits += 6;
        if bits >= 8 {
            bits -= 8;
            out.push(((buf >> bits) & 0xff) as u8);
        }
    }
    out
}

fn load_document_set(writer: &str) -> Vec<(String, Vec<u8>)> {
    let path = fixtures_dir().join(format!("{writer}.documentset.json"));
    let raw = fs::read_to_string(&path)
        .unwrap_or_else(|e| panic!("failed to read {}: {e}", path.display()));
    let parsed: JsonValue = serde_json::from_str(&raw).expect("valid fixture json");
    parsed["documents"]
        .as_array()
        .expect("documents array")
        .iter()
        .map(|entry| {
            let doc_id = entry["documentId"].as_str().expect("documentId").to_string();
            let b64 = entry["bytes"].as_str().expect("bytes");
            (doc_id, decode_base64(b64))
        })
        .collect()
}

fn list_writers() -> Vec<String> {
    let mut writers: Vec<String> = fs::read_dir(fixtures_dir())
        .expect("read legacy-rooms dir")
        .filter_map(|e| e.ok())
        .filter_map(|e| {
            let name = e.file_name().into_string().ok()?;
            name.strip_suffix(".documentset.json").map(|s| s.to_string())
        })
        .collect();
    writers.sort();
    writers
}

#[test]
fn all_legacy_rooms_hydrate_edit_handover_and_compile_in_rust() {
    let writers = list_writers();
    assert!(
        writers.contains(&"v0.4.4".to_string()),
        "expected v0.4.4 fixture in legacy-rooms/"
    );

    for writer in &writers {
        let raw_docs = load_document_set(writer);
        let doc_refs: Vec<(&str, &[u8])> = raw_docs
            .iter()
            .map(|(id, bytes)| (id.as_str(), bytes.as_slice()))
            .collect();

        let (mut room, mut font) = CloudRoomState::from_document_set(&doc_refs)
            .unwrap_or_else(|e| panic!("failed to hydrate {writer}: {e}"));

        // 1. Verify glyphs and drawings
        let mut names: Vec<String> = font.glyphs.iter().map(|g| g.name.to_string()).collect();
        names.sort();
        assert_eq!(names, vec!["A", "B", "space"], "{writer}: glyph names");

        let space = font.glyphs.get("space").expect("space glyph");
        let m_thin = space
            .layers
            .iter()
            .find(|l| l.id.as_deref() == Some("m-thin"))
            .expect("space m-thin");
        assert!((m_thin.width - 220.0).abs() < 1e-6);
        assert!(m_thin.shapes.is_empty());

        let m_black = space
            .layers
            .iter()
            .find(|l| l.id.as_deref() == Some("m-black"))
            .expect("space m-black");
        assert!((m_black.width - 260.0).abs() < 1e-6);
        assert!(m_black.shapes.is_empty());

        let space_free = space
            .layers
            .iter()
            .find(|l| l.id.as_deref() == Some("space-free"))
            .expect("space-free");
        assert!((space_free.width - 240.0).abs() < 1e-6);

        let glyph_a = font.glyphs.get("A").expect("A glyph");
        let a_thin = glyph_a
            .layers
            .iter()
            .find(|l| l.id.as_deref() == Some("m-thin"))
            .expect("A m-thin");
        assert_eq!(a_thin.shapes.len(), 1);
        assert!(a_thin
            .anchors
            .iter()
            .any(|a| a.name == "top" && (a.x - 300.0).abs() < 1e-6 && (a.y - 700.0).abs() < 1e-6));

        // 2. Edit space width and encode push updates
        {
            let space_mut = font.glyphs.get_mut("space").expect("space mut");
            let thin_mut = space_mut
                .layers
                .iter_mut()
                .find(|l| l.id.as_deref() == Some("m-thin"))
                .expect("space m-thin mut");
            thin_mut.width = 255.0;
        }
        let pushed = room
            .encode_push_updates(&font, &["space".to_string()], &[], false)
            .unwrap_or_else(|e| panic!("{writer}: encode_push_updates failed: {e}"));
        assert!(
            !pushed.is_empty(),
            "{writer}: editing space width must produce a Yjs update"
        );
        room.commit_push();

        // 3. Hand over full encoded document set to a fresh linked-window room
        let handover_docs: Vec<(String, Vec<u8>)> = room
            .docs
            .iter()
            .map(|(id, doc)| (id.clone(), encode_ydoc_state(doc)))
            .collect();
        let handover_refs: Vec<(&str, &[u8])> = handover_docs
            .iter()
            .map(|(id, bytes)| (id.as_str(), bytes.as_slice()))
            .collect();
        let (_peer_room, peer_font) = CloudRoomState::from_document_set(&handover_refs)
            .unwrap_or_else(|e| panic!("{writer}: peer handover hydrate failed: {e}"));
        let peer_space_thin = peer_font
            .glyphs
            .get("space")
            .unwrap()
            .layers
            .iter()
            .find(|l| l.id.as_deref() == Some("m-thin"))
            .unwrap();
        assert!((peer_space_thin.width - 255.0).abs() < 1e-6);

        // 4. Compile the hydrated + edited font to TTF bytes
        let ttf = compile_materialized_font(peer_font, &CompileRequest::default())
            .unwrap_or_else(|e| panic!("{writer}: compile_materialized_font failed: {e}"));
        assert!(
            ttf.len() > 256,
            "{writer}: expected valid compiled TTF bytes, got {}",
            ttf.len()
        );
    }
}

/// A UFO's ordinary groups are an additional `format_specific` entry of the
/// font and its stations. A room an older release wrote takes them, and hands
/// them on; one that has none reads as before.
#[test]
fn legacy_rooms_take_ordinary_ufo_groups() {
    const GROUPS: &str = "norad.groups";
    for writer in &list_writers() {
        let raw_docs = load_document_set(writer);
        let doc_refs: Vec<(&str, &[u8])> = raw_docs
            .iter()
            .map(|(id, bytes)| (id.as_str(), bytes.as_slice()))
            .collect();
        let (mut room, mut font) = CloudRoomState::from_document_set(&doc_refs).unwrap();
        assert!(!font.format_specific.contains_key(GROUPS), "{writer}");

        let shared = serde_json::json!({ "capitals": ["A", "B"], "empty": [] });
        let own = serde_json::json!({ "capitals": ["B"] });
        font.format_specific.insert(GROUPS.into(), shared.clone());
        font.masters[1]
            .format_specific
            .insert(GROUPS.into(), own.clone());
        room.encode_push_updates(&font, &[], &[], true).unwrap();
        room.commit_push();

        let handover: Vec<(String, Vec<u8>)> = room
            .docs
            .iter()
            .map(|(id, doc)| (id.clone(), encode_ydoc_state(doc)))
            .collect();
        let handover_refs: Vec<(&str, &[u8])> = handover
            .iter()
            .map(|(id, bytes)| (id.as_str(), bytes.as_slice()))
            .collect();
        let (_, peer) = CloudRoomState::from_document_set(&handover_refs).unwrap();
        assert_eq!(peer.format_specific.get(GROUPS), Some(&shared), "{writer}");
        assert!(!peer.masters[0].format_specific.contains_key(GROUPS));
        assert_eq!(peer.masters[1].format_specific.get(GROUPS), Some(&own));
        compile_materialized_font(peer, &CompileRequest::default()).unwrap();
    }
}
