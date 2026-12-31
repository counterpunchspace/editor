#![cfg(feature = "ydoc")]
//! Updates that are read and written in pieces give the same bytes and the
//! same documents as updates that are held whole.

use counterpunch_core::update_integrity::{
    decode_update_v1_for_apply, validate_update_structure_against_txn,
};
use counterpunch_core::yjs_utils::{
    encode_state_as_update_v1_in_pieces, encode_txn_delta_v1_in_pieces, inspect_update_v1,
    EncodedUpdate,
};
use yrs::updates::decoder::{ByteSource, Decode, DecoderV1};
use yrs::updates::encoder::Encode;
use yrs::{Any, Array, Doc, Map, Options, ReadTxn, StateVector, Text, Transact, Update};

/// An update kept outside, as JavaScript keeps one.
struct Outside(Vec<u8>);

impl ByteSource for Outside {
    fn len(&self) -> usize {
        self.0.len()
    }
    fn copy_to(&self, start: usize, into: &mut [u8]) {
        into.copy_from_slice(&self.0[start..start + into.len()]);
    }
}

impl EncodedUpdate for Outside {
    fn decoder(&self) -> DecoderV1<'_> {
        DecoderV1::from_source(self)
    }
    fn byte_len(&self) -> usize {
        self.0.len()
    }
}

struct Random(u64);

impl Random {
    fn below(&mut self, limit: u32) -> u32 {
        self.0 ^= self.0 << 13;
        self.0 ^= self.0 >> 7;
        self.0 ^= self.0 << 17;
        (self.0 % limit as u64) as u32
    }
}

fn new_doc(client_id: u64) -> Doc {
    Doc::with_options(Options {
        client_id,
        ..Options::default()
    })
}

fn edit(doc: &Doc, random: &mut Random) {
    let map = doc.get_or_insert_map("map");
    let array = doc.get_or_insert_array("array");
    let text = doc.get_or_insert_text("text");
    let mut txn = doc.transact_mut();
    for _ in 0..1 + random.below(6) {
        match random.below(6) {
            0 | 1 => {
                // Some values are longer than a piece.
                let len = [3, 900, 70_000, 200_000][random.below(4) as usize];
                let key = format!("k{}", random.below(6));
                map.insert(&mut txn, key, "é".repeat(len / 2));
            }
            2 => {
                map.remove(&mut txn, &format!("k{}", random.below(6)));
            }
            3 => {
                let at = random.below(array.len(&txn) + 1);
                let values: Vec<Any> = (0..1 + random.below(40))
                    .map(|n| Any::from(n as f64 + 0.5))
                    .collect();
                array.insert_range(&mut txn, at, values);
            }
            4 if array.len(&txn) > 0 => {
                let at = random.below(array.len(&txn));
                let len = 1 + random.below((array.len(&txn) - at).min(20));
                array.remove_range(&mut txn, at, len);
            }
            _ => {
                let at = random.below(text.len(&txn) + 1);
                text.insert(&mut txn, at, "word ");
            }
        }
    }
}

fn state(doc: &Doc) -> Vec<u8> {
    doc.transact()
        .encode_state_as_update_v1(&StateVector::default())
}

fn content(doc: &Doc) -> String {
    let map = doc.get_or_insert_map("map");
    let array = doc.get_or_insert_array("array");
    let text = doc.get_or_insert_text("text");
    let txn = doc.transact();
    let mut entries: Vec<String> = map.iter(&txn).map(|(k, v)| format!("{k}={v}")).collect();
    entries.sort();
    let items: Vec<String> = array.iter(&txn).map(|v| v.to_string(&txn)).collect();
    use yrs::GetString;
    format!("{entries:?} {items:?} {}", text.get_string(&txn))
}

fn apply_whole(doc: &Doc, update: &[u8]) {
    let decoded = Update::decode_v1(update).unwrap();
    doc.transact_mut().apply_update(decoded);
}

/// What the module does with an update from another window or a room.
fn apply_newer(doc: &Doc, update: &[u8]) {
    let outside = Outside(update.to_vec());
    let mut txn = doc.transact_mut();
    validate_update_structure_against_txn(&txn, &outside, "doc")
        .unwrap_or_else(|_| panic!("an update with gaps"));
    let known = txn.state_vector();
    let decoded = decode_update_v1_for_apply(&outside, &known, "doc").unwrap();
    txn.apply_update(decoded);
}

fn in_pieces(doc: &Doc, known: &StateVector) -> Vec<u8> {
    let bytes = std::cell::RefCell::new(Vec::new());
    let mut whole = 0;
    encode_state_as_update_v1_in_pieces(&doc.transact(), known, |len| {
        whole = len;
        |piece: &[u8]| {
            assert!(piece.len() <= 64 * 1024);
            bytes.borrow_mut().extend_from_slice(piece)
        }
    });
    let bytes = bytes.into_inner();
    assert_eq!(bytes.len(), whole);
    bytes
}

#[test]
fn random_documents_are_the_same_in_pieces() {
    for seed in 1..=20u64 {
        let mut random = Random(seed.wrapping_mul(0x9E37_79B9_7F4A_7C15));
        let docs = [new_doc(1), new_doc(2), new_doc(3)];
        // `plain` gets what `docs[0]` gets, but decoded whole.
        let plain = new_doc(4);
        for _ in 0..12 {
            for doc in &docs {
                let before = doc.transact().snapshot();
                edit(doc, &mut random);
                let bytes = std::cell::RefCell::new(Vec::new());
                encode_txn_delta_v1_in_pieces(&doc.transact(), &before, |_| {
                    |piece: &[u8]| bytes.borrow_mut().extend_from_slice(piece)
                });
                let delta = bytes.into_inner();
                if !delta.is_empty() {
                    assert_eq!(Update::decode_v1(&delta).unwrap().encode_v1().len(), delta.len());
                }
            }
            // The first document’s own edits.
            apply_whole(&plain, &state(&docs[0]));

            let from = 1 + random.below(2) as usize;
            let known = docs[0].transact().state_vector();
            // Whole states hold much that is known; diffs do not.
            let update = if random.below(2) == 0 {
                state(&docs[from])
            } else {
                in_pieces(&docs[from], &known)
            };
            let outside = Outside(update.clone());
            assert_eq!(
                format!("{:?}", inspect_update_v1(&outside).unwrap().struct_count),
                format!("{:?}", inspect_update_v1(&update).unwrap().struct_count)
            );
            apply_newer(&docs[0], &update);
            apply_whole(&plain, &update);
            assert!(docs[0].transact().store().pending_update().is_none());
            assert_eq!(content(&docs[0]), content(&plain), "seed {seed}");
            assert_eq!(
                docs[0].transact().snapshot(),
                plain.transact().snapshot(),
                "seed {seed}"
            );

            if random.below(3) == 0 {
                apply_newer(&docs[from], &state(&docs[0]));
                assert_eq!(content(&docs[from]), content(&docs[0]), "seed {seed}");
            }
        }
        for doc in &docs {
            for known in [StateVector::default(), docs[0].transact().state_vector()] {
                assert_eq!(
                    in_pieces(doc, &known).len(),
                    doc.transact().encode_state_as_update_v1(&known).len()
                );
            }
        }
    }
}

#[test]
fn a_document_of_one_client_has_the_same_bytes_in_pieces() {
    let doc = new_doc(7);
    let mut random = Random(99);
    for _ in 0..40 {
        edit(&doc, &mut random);
    }
    for n in 0..100 {
        doc.get_or_insert_map("map").insert(
            &mut doc.transact_mut(),
            format!("long{n}"),
            "y".repeat(n * 50),
        );
    }
    assert!(state(&doc).len() > 3 * 64 * 1024);
    assert_eq!(in_pieces(&doc, &StateVector::default()), state(&doc));
}

#[test]
fn an_update_cut_off_anywhere_is_refused() {
    let doc = new_doc(7);
    doc.get_or_insert_map("map")
        .insert(&mut doc.transact_mut(), "long", "x".repeat(150_000));
    let whole = state(&doc);
    for len in [0, 1, 5, 20, 65_535, 65_536, 65_537, 131_072, whole.len() - 1] {
        let cut = Outside(whole[..len].to_vec());
        assert!(Update::decode(&mut cut.decoder()).is_err(), "{len}");
    }
    assert!(Update::decode(&mut Outside(whole).decoder()).is_ok());
}
