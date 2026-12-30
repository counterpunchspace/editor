//! Pure-Rust core for Counterpunch: font object model, layered `FontDelta`
//! copy-on-write arena, domain invariants, automatic composite & metrics-key
//! recomposition, sparse package saves, `fontc` compilation, `harfrust` shaping,
//! and `yrs` cloud room hydration.
//!
//! Target-agnostic: contains no `wasm-bindgen` and no `pyo3` bindings.

pub mod contextual_positioning;
pub mod convert;
pub mod doc_store;
pub mod expand_strokes;
pub mod glyph_slots;
pub mod inktrap;
pub mod kerning_groups;
pub mod model_ops;
pub mod pen;
pub mod axis_ops;
pub mod station_ops;
pub mod error {
// Error types for `counterpunch-core`.

use std::fmt;

/// Result alias for `counterpunch-core` operations.
pub type CoreResult<T> = Result<T, CoreError>;

/// Errors returned by `counterpunch-core` arena and model operations.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CoreError {
    /// The referenced `FontHandle` does not exist or has been dropped.
    FontNotFound(u32),
    /// Attempted to mutate a font opened in read-only mode.
    ReadOnly(String),
    /// A requested glyph name was not found in the font.
    GlyphNotFound(String),
    /// A requested drawing ID or station drawing was not found.
    DrawingNotFound(String),
    /// A requested shape index or ID was not found.
    ShapeNotFound(String),
    /// A requested node index or ID was not found.
    NodeNotFound(String),
    /// A requested anchor index or name was not found.
    AnchorNotFound(String),
    /// A requested station ID was not found.
    StationNotFound(String),
    /// A requested axis ID or tag was not found.
    AxisNotFound(String),
    /// Invalid argument or invariant violation.
    InvalidArgument(String),
    /// Serialization or deserialization failed.
    Serialization(String),
    /// Compilation failed.
    Compile(String),
    /// Shaping failed.
    Shaping(String),
    /// Cloud / Yjs hydration failed.
    Hydration(String),
    /// Filesystem I/O failed.
    Io(String),
}

impl fmt::Display for CoreError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            CoreError::FontNotFound(id) => write!(f, "Font handle {id} not found"),
            CoreError::ReadOnly(msg) => write!(f, "Font is read-only: {msg}"),
            CoreError::GlyphNotFound(name) => write!(f, "Glyph not found: {name}"),
            CoreError::DrawingNotFound(id) => write!(f, "Drawing not found: {id}"),
            CoreError::ShapeNotFound(id) => write!(f, "Shape not found: {id}"),
            CoreError::NodeNotFound(id) => write!(f, "Node not found: {id}"),
            CoreError::AnchorNotFound(id) => write!(f, "Anchor not found: {id}"),
            CoreError::StationNotFound(id) => write!(f, "Station not found: {id}"),
            CoreError::AxisNotFound(id) => write!(f, "Axis not found: {id}"),
            CoreError::InvalidArgument(msg) => write!(f, "Invalid argument: {msg}"),
            CoreError::Serialization(msg) => write!(f, "Serialization error: {msg}"),
            CoreError::Compile(msg) => write!(f, "Compile error: {msg}"),
            CoreError::Shaping(msg) => write!(f, "Shaping error: {msg}"),
            CoreError::Hydration(msg) => write!(f, "Hydration error: {msg}"),
            CoreError::Io(msg) => write!(f, "I/O error: {msg}"),
        }
    }
}

impl std::error::Error for CoreError {}

}
pub mod font_introspection;
pub use font_introspection::font_reader;
pub mod handles {
// Stable handle types and open options.

use serde::{Deserialize, Serialize};
use std::path::PathBuf;

/// Opaque handle to a font (live or copy-on-write clone) inside a `SessionArena`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub struct FontHandle(pub u32);

/// Options controlling how a font is opened in a `SessionArena`.
#[derive(Debug, Clone)]
pub struct FontOpenOptions {
    /// Whether cascading recomposition (automatic composites & metrics keys) runs
    /// automatically on edits. Required explicitly by CPython `Font.open()`;
    /// always `true` for cloud fonts.
    pub automatics: bool,
    /// When `true`, direct mutations return `CoreError::ReadOnly`, while
    /// `copy_font()` still allows local speculative clones.
    pub read_only: bool,
    /// Optional source file or package directory on disk (used for sparse saves).
    pub source_path: Option<PathBuf>,
}

impl FontOpenOptions {
    /// Default options for an editable live font with automatics enabled.
    pub fn live_editable(automatics: bool) -> Self {
        Self {
            automatics,
            read_only: false,
            source_path: None,
        }
    }

    /// Options for a speculative in-memory clone.
    pub fn speculative_clone(automatics: bool) -> Self {
        Self {
            automatics,
            read_only: false,
            source_path: None,
        }
    }

    /// Options for a cloud-backed font (automatics are mandatory).
    pub fn cloud(read_only: bool) -> Self {
        Self {
            automatics: true,
            read_only,
            source_path: None,
        }
    }
}

/// Generates a new stable UUID v4 identifier for drawings, shapes, nodes, anchors, or guides.
pub fn generate_stable_id() -> String {
    uuid::Uuid::new_v4().to_string()
}

}
pub use layer::{interpolation, FontDomainStore};
pub use metrics::kerning;
pub mod layer;
pub use metrics::locations;
pub mod metrics;
pub use path_ops::path_boolean;
pub mod path_ops;
pub mod preflight;
pub mod recomposition;
pub mod session;
pub use session::sparse_save;

#[cfg(feature = "compiler")]
pub mod compile;
#[cfg(feature = "shaping")]
pub mod shaping;
#[cfg(feature = "ydoc")]
pub mod batch_ops;
#[cfg(feature = "ydoc")]
pub use ydoc::drawing_geometry;
#[cfg(feature = "ydoc")]
pub use yjs_utils::room_move;
#[cfg(feature = "ydoc")]
pub use yjs_utils::update_integrity;
#[cfg(feature = "ydoc")]
pub use yjs_utils::update_split;
#[cfg(feature = "ydoc")]
pub mod ydoc;
#[cfg(feature = "ydoc")]
pub use ydoc::ydoc_path;
#[cfg(feature = "ydoc")]
pub use ydoc::ydoc_read;
#[cfg(feature = "ydoc")]
pub use ydoc::ydoc_write;
#[cfg(feature = "ydoc")]
pub mod structure_history;
#[cfg(feature = "ydoc")]
pub mod structure_combine;
#[cfg(feature = "ydoc")]
pub mod yjs_utils;

pub use error::{CoreError, CoreResult};
pub use handles::{FontHandle, FontOpenOptions};
pub use layer::{DirtyReport, FontDelta, FontLayer, FontParent, SharedUnifiedFont};
pub use session::SessionArena;

#[cfg(test)]
mod tests {
    use super::*;
    use crate::metrics::COMPONENT_ALIGNMENT_KEY;
    use crate::recomposition::is_component_automatic;
    use crate::sparse_save::{plan_sparse_package_save, PackageFormat};
    use babelfont::{NodeType, Shape};
    use indexmap::IndexMap;
    use smol_str::SmolStr;

    fn rect_path(x0: f64, y0: f64, x1: f64, y1: f64, id: &str) -> serde_json::Value {
        serde_json::json!({
            "id": id,
            "closed": true,
            "nodes": [
                {"id": format!("{id}-n0"), "x": x0, "y": y0, "nodetype": "Line"},
                {"id": format!("{id}-n1"), "x": x1, "y": y0, "nodetype": "Line"},
                {"id": format!("{id}-n2"), "x": x1, "y": y1, "nodetype": "Line"},
                {"id": format!("{id}-n3"), "x": x0, "y": y1, "nodetype": "Line"}
            ],
            "format_specific": {}
        })
    }

    fn comp(reference: &str, id: &str, tx: f64, ty: f64, automatic: bool) -> serde_json::Value {
        serde_json::json!({
            "id": id,
            "reference": reference,
            "transform": {
                "translation": [tx, ty],
                "scale": [1.0, 1.0],
                "rotation": 0.0,
                "skew": [0.0, 0.0],
                "tcenter": [0.0, 0.0]
            },
            "format_specific": {
                COMPONENT_ALIGNMENT_KEY: if automatic { 1 } else { -1 }
            }
        })
    }

    fn anchor(name: &str, x: f64, y: f64, id: &str) -> serde_json::Value {
        serde_json::json!({
            "id": id,
            "name": name,
            "x": x,
            "y": y,
            "format_specific": {}
        })
    }

    fn layer_json(
        id: &str,
        master: &str,
        width: f64,
        shapes: Vec<serde_json::Value>,
        anchors: Vec<serde_json::Value>,
    ) -> serde_json::Value {
        serde_json::json!({
            "id": id,
            "width": width,
            "shapes": shapes,
            "anchors": anchors,
            "guides": [],
            "master": {"type": "DefaultForMaster", "master": master},
            "is_background": false,
            "format_specific": {}
        })
    }

    /// Mirrors `tests/python-api-contract/fixtures.py` 1:1.
    fn contract_fixture_json() -> String {
        let m_reg = "m-reg";
        let m_bold = "m-bold";
        serde_json::json!({
            "upm": 1000,
            "version": [1, 0],
            "date": "2026-01-01T00:00:00Z",
            "axes": [{
                "id": "axis-wght",
                "name": {"dflt": "Weight"},
                "tag": "wght",
                "min": 400,
                "default": 400,
                "max": 700,
                "hidden": false,
                "values": [],
                "format_specific": {}
            }],
            "masters": [
                {
                    "id": m_reg,
                    "name": {"dflt": "Regular"},
                    "location": {"wght": 400},
                    "metrics": {"Ascender": 800, "CapHeight": 700, "XHeight": 500, "Descender": -200},
                    "guides": [],
                    "kerning": {"A:V": -40, "@kern1_A:@kern2_V": -20},
                    "kerning_rtl": {"reh-ar:alef-ar": -60},
                    "format_specific": {}
                },
                {
                    "id": m_bold,
                    "name": {"dflt": "Bold"},
                    "location": {"wght": 700},
                    "metrics": {"Ascender": 820, "CapHeight": 700, "XHeight": 520, "Descender": -200},
                    "guides": [],
                    "kerning": {"A:V": -60, "@kern1_A:@kern2_V": -30},
                    "kerning_rtl": {},
                    "format_specific": {}
                }
            ],
            "instances": [
                {"id": "inst-reg", "name": {"dflt": "Regular"}, "location": {"wght": 400}, "custom_names": {}, "format_specific": {}},
                {"id": "inst-bold", "name": {"dflt": "Bold"}, "location": {"wght": 700}, "custom_names": {}, "format_specific": {}}
            ],
            "names": {"family_name": {"dflt": "ContractSans"}},
            "first_kern_groups": {"kern1_A": ["A"]},
            "second_kern_groups": {"kern2_V": ["V"]},
            "features": {
                "classes": {},
                "prefixes": {},
                "features": [["liga", {"code": "sub A V by A_V;", "automatic": false}]],
                "include_paths": []
            },
            "custom_ot_values": [],
            "variation_sequences": {},
            "format_specific": {},
            "glyphs": [
                {
                    "name": ".notdef", "category": "Base", "codepoints": [], "exported": true, "format_specific": {},
                    "layers": [
                        layer_json("nd-reg", m_reg, 500.0, vec![rect_path(50.0, 0.0, 450.0, 700.0, "nd-reg-p0")], vec![]),
                        layer_json("nd-bold", m_bold, 540.0, vec![rect_path(40.0, 0.0, 500.0, 700.0, "nd-bold-p0")], vec![])
                    ]
                },
                {
                    "name": "a", "category": "Base", "codepoints": [97], "exported": true, "format_specific": {},
                    "layers": [
                        layer_json("a-reg", m_reg, 500.0, vec![rect_path(50.0, 0.0, 450.0, 500.0, "a-reg-p0")],
                            vec![anchor("top", 250.0, 520.0, "a-reg-t"), anchor("bottom", 250.0, -20.0, "a-reg-b")]),
                        layer_json("a-bold", m_bold, 560.0, vec![rect_path(40.0, 0.0, 520.0, 520.0, "a-bold-p0")],
                            vec![anchor("top", 280.0, 540.0, "a-bold-t"), anchor("bottom", 280.0, -20.0, "a-bold-b")])
                    ]
                },
                {
                    "name": "dieresiscomb", "category": "Mark", "codepoints": [776], "exported": true, "format_specific": {},
                    "layers": [
                        layer_json("dier-reg", m_reg, 0.0, vec![rect_path(100.0, 560.0, 260.0, 660.0, "dier-reg-p0")],
                            vec![anchor("_top", 180.0, 520.0, "dier-reg-t")]),
                        layer_json("dier-bold", m_bold, 0.0, vec![rect_path(90.0, 580.0, 270.0, 690.0, "dier-bold-p0")],
                            vec![anchor("_top", 180.0, 540.0, "dier-bold-t")])
                    ]
                },
                {
                    "name": "acutecomb", "category": "Mark", "codepoints": [769], "exported": true, "format_specific": {},
                    "layers": [
                        layer_json("ac-reg", m_reg, 0.0, vec![rect_path(120.0, 560.0, 220.0, 700.0, "ac-reg-p0")],
                            vec![anchor("_top", 170.0, 520.0, "ac-reg-t")]),
                        layer_json("ac-bold", m_bold, 0.0, vec![rect_path(110.0, 580.0, 230.0, 720.0, "ac-bold-p0")],
                            vec![anchor("_top", 170.0, 540.0, "ac-bold-t")])
                    ]
                },
                {
                    "name": "dotbelowcomb", "category": "Mark", "codepoints": [803], "exported": true, "format_specific": {},
                    "layers": [
                        layer_json("db-reg", m_reg, 0.0, vec![rect_path(140.0, -140.0, 220.0, -60.0, "db-reg-p0")],
                            vec![anchor("_bottom", 180.0, -20.0, "db-reg-b")]),
                        layer_json("db-bold", m_bold, 0.0, vec![rect_path(130.0, -150.0, 230.0, -50.0, "db-bold-p0")],
                            vec![anchor("_bottom", 180.0, -20.0, "db-bold-b")])
                    ]
                },
                {
                    "name": "A", "category": "Base", "codepoints": [65], "exported": true, "format_specific": {},
                    "layers": [
                        layer_json("A-reg", m_reg, 600.0, vec![rect_path(40.0, 0.0, 560.0, 700.0, "A-reg-p0")], vec![]),
                        layer_json("A-bold", m_bold, 640.0, vec![rect_path(30.0, 0.0, 610.0, 700.0, "A-bold-p0")], vec![])
                    ]
                },
                {
                    "name": "V", "category": "Base", "codepoints": [86], "exported": true, "format_specific": {},
                    "layers": [
                        layer_json("V-reg", m_reg, 600.0, vec![rect_path(30.0, 0.0, 570.0, 700.0, "V-reg-p0")], vec![]),
                        layer_json("V-bold", m_bold, 640.0, vec![rect_path(25.0, 0.0, 615.0, 700.0, "V-bold-p0")], vec![])
                    ]
                },
                {
                    "name": "adieresis", "category": "Base", "codepoints": [228], "exported": true, "format_specific": {},
                    "layers": [
                        layer_json("ad-reg", m_reg, 500.0, vec![comp("a", "ad-r-0", 0.0, 0.0, true), comp("dieresiscomb", "ad-r-1", 70.0, 0.0, true)], vec![]),
                        layer_json("ad-bold", m_bold, 560.0, vec![comp("a", "ad-b-0", 0.0, 0.0, true), comp("dieresiscomb", "ad-b-1", 100.0, 0.0, true)], vec![])
                    ]
                },
                {
                    "name": "adieresis.dotbelow", "category": "Base", "codepoints": [], "exported": true, "format_specific": {},
                    "layers": [
                        layer_json("adot-reg", m_reg, 500.0, vec![comp("adieresis", "adot-r-0", 0.0, 0.0, true), comp("dotbelowcomb", "adot-r-1", 70.0, 0.0, true)], vec![]),
                        layer_json("adot-bold", m_bold, 560.0, vec![comp("adieresis", "adot-b-0", 0.0, 0.0, true), comp("dotbelowcomb", "adot-b-1", 100.0, 0.0, true)], vec![])
                    ]
                },
                {
                    "name": "A_V", "category": "Ligature", "codepoints": [], "exported": true, "format_specific": {},
                    "layers": [
                        layer_json("AV-reg", m_reg, 1160.0, vec![comp("A", "av-r-0", 0.0, 0.0, true), comp("V", "av-r-1", 560.0, 0.0, true)], vec![]),
                        layer_json("AV-bold", m_bold, 1220.0, vec![comp("A", "av-b-0", 0.0, 0.0, true), comp("V", "av-b-1", 580.0, 0.0, true)], vec![])
                    ]
                },
                {
                    "name": "A.dup", "category": "Base", "codepoints": [], "exported": true, "format_specific": {},
                    "layers": [
                        layer_json("Adup-reg", m_reg, 600.0, vec![comp("A", "adup-r-0", 0.0, 0.0, true)], vec![]),
                        layer_json("Adup-bold", m_bold, 640.0, vec![comp("A", "adup-b-0", 0.0, 0.0, true)], vec![])
                    ]
                },
                {
                    "name": "adieresis.offset", "category": "Base", "codepoints": [], "exported": true,
                    "format_specific": {"metric_left": "=+25", "metric_right": "=-15"},
                    "layers": [
                        layer_json("aoff-reg", m_reg, 500.0, vec![comp("a", "aoff-r-0", 0.0, 0.0, true), comp("dieresiscomb", "aoff-r-1", 70.0, 0.0, true)], vec![]),
                        layer_json("aoff-bold", m_bold, 560.0, vec![comp("a", "aoff-b-0", 0.0, 0.0, true), comp("dieresiscomb", "aoff-b-1", 100.0, 0.0, true)], vec![])
                    ]
                },
                {
                    "name": "adieresis.manual", "category": "Base", "codepoints": [], "exported": true, "format_specific": {},
                    "layers": [
                        layer_json("aman-reg", m_reg, 500.0, vec![comp("a", "aman-r-0", 0.0, 0.0, false), comp("dieresiscomb", "aman-r-1", 70.0, 0.0, false)], vec![]),
                        layer_json("aman-bold", m_bold, 560.0, vec![comp("a", "aman-b-0", 0.0, 0.0, false), comp("dieresiscomb", "aman-b-1", 100.0, 0.0, false)], vec![])
                    ]
                },
                {
                    "name": "n", "category": "Base", "codepoints": [110], "exported": true,
                    "format_specific": {"metric_left": "=a", "metric_right": "=a+20"},
                    "layers": [
                        layer_json("n-reg", m_reg, 500.0, vec![rect_path(50.0, 0.0, 430.0, 500.0, "n-reg-p0")], vec![]),
                        layer_json("n-bold", m_bold, 560.0, vec![rect_path(40.0, 0.0, 500.0, 520.0, "n-bold-p0")], vec![])
                    ]
                },
                {
                    "name": "m", "category": "Base", "codepoints": [109], "exported": true,
                    "format_specific": {"metric_left": "=adieresis", "metric_right": "=adieresis"},
                    "layers": [
                        layer_json("m-reg", m_reg, 780.0, vec![rect_path(50.0, 0.0, 730.0, 500.0, "m-reg-p0")], vec![]),
                        layer_json("m-bold", m_bold, 840.0, vec![rect_path(40.0, 0.0, 800.0, 520.0, "m-bold-p0")], vec![])
                    ]
                }
            ]
        })
        .to_string()
    }

    fn comp_tx_ty(
        arena: &SessionArena,
        h: FontHandle,
        g: &str,
        d_id: &str,
        idx: usize,
    ) -> (f64, f64) {
        let glyph = arena.layer(h).unwrap().get_glyph(g).unwrap();
        let d = glyph
            .layers
            .iter()
            .find(|l| l.id.as_deref() == Some(d_id))
            .unwrap();
        let Shape::Component(c) = &d.shapes[idx] else {
            panic!("not a component");
        };
        c.transform.translation
    }

    fn drawing_width(arena: &SessionArena, h: FontHandle, g: &str, d_id: &str) -> f64 {
        let glyph = arena.layer(h).unwrap().get_glyph(g).unwrap();
        glyph
            .layers
            .iter()
            .find(|l| l.id.as_deref() == Some(d_id))
            .unwrap()
            .width as f64
    }

    #[test]
    fn eager_automatic_recomposition_all_edit_types() {
        let mut arena = SessionArena::new();
        let h = arena
            .open_json(
                &contract_fixture_json(),
                FontOpenOptions::live_editable(true),
            )
            .unwrap();

        // Preconditions: all automatic composites explicitly automatic; manual is false
        for g in [
            "adieresis",
            "adieresis.dotbelow",
            "A_V",
            "A.dup",
            "adieresis.offset",
        ] {
            let reg_id = arena.find_station_drawing_id(h, g, "m-reg").unwrap();
            assert!(arena.is_automatic_aligned_drawing(h, g, &reg_id).unwrap());
            let glyph = arena.layer(h).unwrap().get_glyph(g).unwrap();
            for s in &glyph.layers[0].shapes {
                let Shape::Component(c) = s else {
                    panic!("expected component");
                };
                assert!(is_component_automatic(c));
            }
        }
        assert!(!arena
            .is_automatic_aligned_drawing(h, "adieresis.manual", "aman-reg")
            .unwrap());

        // 1. Outline / node edit on `a` -> cascades eagerly to `n` AND transitively via `adieresis` to `m`!
        arena
            .set_node_position(h, "a", "a-reg", 0, 0, 80.0, 0.0)
            .unwrap();
        arena
            .set_node_position(h, "a", "a-reg", 0, 3, 80.0, 500.0)
            .unwrap();
        assert!((arena.drawing_lsb(h, "n", "n-reg").unwrap() - 80.0).abs() < 0.05);
        assert!((arena.drawing_lsb(h, "m", "m-reg").unwrap() - 80.0).abs() < 0.05);
        assert!((drawing_width(&arena, h, "adieresis.manual", "aman-reg") - 500.0).abs() < 0.05);

        // Node insert & remove on `a`
        arena
            .insert_node(h, "a", "a-reg", 0, 2, 480.0, 250.0, NodeType::Line, false)
            .unwrap();
        assert!((arena.drawing_rsb(h, "n", "n-reg").unwrap() - 40.0).abs() < 0.05);
        assert!((arena.drawing_rsb(h, "m", "m-reg").unwrap() - 20.0).abs() < 0.05);
        arena.remove_node(h, "a", "a-reg", 0, 2).unwrap();
        assert!((arena.drawing_rsb(h, "n", "n-reg").unwrap() - 70.0).abs() < 0.05);
        assert!((arena.drawing_rsb(h, "m", "m-reg").unwrap() - 50.0).abs() < 0.05);

        // 2. Width edit on `a` and `A` -> cascades eagerly!
        arena.set_drawing_width(h, "a", "a-reg", 580.0).unwrap();
        assert!((drawing_width(&arena, h, "adieresis", "ad-reg") - 580.0).abs() < 0.05);
        assert!((drawing_width(&arena, h, "adieresis.dotbelow", "adot-reg") - 580.0).abs() < 0.05);
        assert!((drawing_width(&arena, h, "adieresis.offset", "aoff-reg") - 590.0).abs() < 0.05);
        assert!((drawing_width(&arena, h, "adieresis.manual", "aman-reg") - 500.0).abs() < 0.05);

        arena.set_drawing_width(h, "A", "A-reg", 650.0).unwrap();
        assert!((drawing_width(&arena, h, "A.dup", "Adup-reg") - 650.0).abs() < 0.05);
        assert!((comp_tx_ty(&arena, h, "A_V", "AV-reg", 1).0 - 610.0).abs() < 0.05);
        assert!((drawing_width(&arena, h, "A_V", "AV-reg") - 1210.0).abs() < 0.05);

        // 3. Anchor move on `a` (top + bottom) and `dieresiscomb` -> cascades eagerly (including transitive dotbelow)!
        arena
            .update_anchor(h, "a", "a-reg", 0, Some(280.0), Some(545.0), None)
            .unwrap();
        assert_eq!(
            comp_tx_ty(&arena, h, "adieresis", "ad-reg", 1),
            (100.0, 25.0)
        );
        assert_eq!(
            comp_tx_ty(&arena, h, "adieresis.manual", "aman-reg", 1),
            (70.0, 0.0)
        );

        arena
            .update_anchor(h, "a", "a-reg", 1, Some(290.0), Some(-50.0), None)
            .unwrap();
        assert_eq!(
            comp_tx_ty(&arena, h, "adieresis.dotbelow", "adot-reg", 1),
            (110.0, -30.0)
        );

        // 4. Component reference swap + automaticAlignment toggle
        arena
            .set_component_reference(h, "adieresis", "ad-reg", 1, "acutecomb")
            .unwrap();
        assert_eq!(
            comp_tx_ty(&arena, h, "adieresis", "ad-reg", 1),
            (110.0, 25.0)
        ); // 280-170, 545-520

        arena
            .set_component_automatic_alignment(h, "adieresis", "ad-reg", 1, false)
            .unwrap();
        assert!(!arena
            .is_automatic_aligned_drawing(h, "adieresis", "ad-reg")
            .unwrap());
        arena.set_drawing_width(h, "a", "a-reg", 600.0).unwrap();
        assert!((drawing_width(&arena, h, "adieresis", "ad-reg") - 580.0).abs() < 0.05); // frozen
        arena
            .set_component_automatic_alignment(h, "adieresis", "ad-reg", 1, true)
            .unwrap();
        assert!((drawing_width(&arena, h, "adieresis", "ad-reg") - 600.0).abs() < 0.05); // snapped!

        // 5. Kerning pair, @group, and group membership -> cascades eagerly to `A_V`!
        arena
            .set_kerning_pair(h, "m-reg", "A:V", Some(-100))
            .unwrap();
        assert!((comp_tx_ty(&arena, h, "A_V", "AV-reg", 1).0 - 550.0).abs() < 0.05); // 650 - 100
        arena.set_kerning_pair(h, "m-reg", "A:V", None).unwrap(); // falls back to @kern1_A:@kern2_V (-20)
        assert!((comp_tx_ty(&arena, h, "A_V", "AV-reg", 1).0 - 630.0).abs() < 0.05);
        arena
            .set_kerning_pair(h, "m-reg", "@kern1_A:@kern2_V", Some(-75))
            .unwrap();
        assert!((comp_tx_ty(&arena, h, "A_V", "AV-reg", 1).0 - 575.0).abs() < 0.05);
        let mut empty_groups = IndexMap::new();
        empty_groups.insert(SmolStr::new("kern1_A"), Vec::new());
        arena.set_kern_groups(h, true, empty_groups).unwrap();
        assert!((comp_tx_ty(&arena, h, "A_V", "AV-reg", 1).0 - 650.0).abs() < 0.05);

        // 6. Multi-station isolation: Bold remained completely untouched!
        assert!((drawing_width(&arena, h, "adieresis", "ad-bold") - 560.0).abs() < 0.05);
        assert_eq!(
            comp_tx_ty(&arena, h, "adieresis", "ad-bold", 1),
            (100.0, 0.0)
        );
        assert!((drawing_width(&arena, h, "A_V", "AV-bold") - 1220.0).abs() < 0.05);
    }

    #[test]
    fn automatics_false_performs_pure_raw_data_access() {
        let mut arena = SessionArena::new();
        let h = arena
            .open_json(
                &contract_fixture_json(),
                FontOpenOptions::live_editable(false),
            )
            .unwrap();

        arena.set_drawing_width(h, "a", "a-reg", 620.0).unwrap();
        // With automatics=false, `adieresis` must NOT cascade
        assert!((drawing_width(&arena, h, "adieresis", "ad-reg") - 500.0).abs() < 0.05);
    }

    #[test]
    fn cow_copy_isolation_apply_delta_and_sparse_save_plan() {
        let mut arena = SessionArena::new();
        let live = arena
            .open_json(&contract_fixture_json(), FontOpenOptions::cloud(true))
            .unwrap();

        // Read-only cloud font refuses direct mutation
        assert!(matches!(
            arena.set_drawing_width(live, "a", "a-reg", 600.0),
            Err(CoreError::ReadOnly(_))
        ));

        // O(1) copy is editable even when parent is read-only
        let trial = arena.copy_font(live, None).unwrap();
        arena.set_drawing_width(trial, "a", "a-reg", 600.0).unwrap();
        assert!((drawing_width(&arena, trial, "adieresis", "ad-reg") - 600.0).abs() < 0.05);
        // Live font untouched
        assert!((drawing_width(&arena, live, "a", "a-reg") - 500.0).abs() < 0.05);
        assert!((drawing_width(&arena, live, "adieresis", "ad-reg") - 500.0).abs() < 0.05);

        // Sparse save plan includes ONLY the dirty glyphs (`a` + cascaded dependents), not untouched `A`/`V`
        let dirty = arena.dirty_report(trial).unwrap();
        assert!(dirty.modified_glyphs.contains("a"));
        assert!(dirty.modified_glyphs.contains("adieresis"));
        assert!(!dirty.modified_glyphs.contains("A"));
        assert!(!dirty.modified_glyphs.contains("V"));

        let plan = plan_sparse_package_save(&dirty, PackageFormat::GlyphsPackage);
        assert!(plan.write_glyphs.iter().any(|g| g == "a"));
        assert!(!plan.write_glyphs.iter().any(|g| g == "V"));
        assert!(plan
            .write_metadata_files
            .contains(&"order.plist".to_string()));
        assert!(!plan
            .write_metadata_files
            .contains(&"fontinfo.plist".to_string()));

        // Promote trial into an editable live font via apply_delta
        let live_rw = arena
            .open_json(
                &contract_fixture_json(),
                FontOpenOptions::live_editable(true),
            )
            .unwrap();
        arena.apply_delta(live_rw, trial).unwrap();
        assert!((drawing_width(&arena, live_rw, "adieresis", "ad-reg") - 600.0).abs() < 0.05);
        assert!(arena.drop_font(trial));
    }

    #[cfg(all(feature = "compiler", feature = "shaping"))]
    #[test]
    fn speculative_compile_and_harfrust_shaping_end_to_end() {
        let mut arena = SessionArena::new();
        let live = arena
            .open_json(
                &contract_fixture_json(),
                FontOpenOptions::live_editable(true),
            )
            .unwrap();

        let trial = arena.copy_font(live, None).unwrap();
        arena.set_drawing_width(trial, "a", "a-reg", 620.0).unwrap();

        let req = crate::compile::CompileRequest {
            subset_glyphs: Some(vec!["a".into(), "adieresis".into()]),
            skip_features: true,
            ..Default::default()
        };
        let live_ttf = crate::compile::compile_font_handle(&arena, live, &req).unwrap();
        let trial_ttf = crate::compile::compile_font_handle(&arena, trial, &req).unwrap();

        let live_shaped =
            crate::shaping::shape_ttf_bytes(&live_ttf, "aä", &[("wght", 400.0)], &[]).unwrap();
        let trial_shaped =
            crate::shaping::shape_ttf_bytes(&trial_ttf, "aä", &[("wght", 400.0)], &[]).unwrap();

        assert_eq!(live_shaped.len(), 2);
        assert_eq!(trial_shaped.len(), 2);
        assert_eq!(live_shaped[0].x_advance, 500);
        assert_eq!(live_shaped[1].x_advance, 500);
        assert_eq!(trial_shaped[0].x_advance, 620);
        assert_eq!(trial_shaped[1].x_advance, 620);
    }

    #[test]
    fn cw15_to_compile_drawing_does_not_double_add_metrics_key_offsets_to_width() {
        let mut arena = SessionArena::new();
        let h = arena
            .open_json(&contract_fixture_json(), FontOpenOptions::live_editable(true))
            .unwrap();

        // Add relative metrics keys (`=+20` left, `=+30` right) to `adieresis`
        // whose resting width already includes the offsets (550 = 500 + 20 + 30).
        {
            let mut g = arena.layer(h).unwrap().get_glyph("adieresis").unwrap().clone();
            g.layers[0].width = 550.0;
            g.layers[0].format_specific.insert(
                crate::metrics::DRAWING_METRIC_LEFT_KEY.to_string(),
                serde_json::json!("=+20"),
            );
            g.layers[0].format_specific.insert(
                crate::metrics::DRAWING_METRIC_RIGHT_KEY.to_string(),
                serde_json::json!("=+30"),
            );
            arena.upsert_glyph_from_remote(h, g).unwrap();
        }

        let compiled = arena.to_compile_drawing(h, "adieresis", "ad-reg").unwrap();
        // Width must stay 550.0 (NOT 600.0 from double-adding 20 + 30)
        assert!((compiled.width as f64 - 550.0).abs() < 1e-6);
        // Component X translation must have left_offset (+20) baked in
        let Shape::Component(c0) = &compiled.shapes[0] else {
            panic!("expected component");
        };
        assert!((c0.transform.translation.0 - 20.0).abs() < 1e-6);
    }

    #[test]
    fn cw16_apply_delta_stops_at_lca_fork_point() {
        let mut arena = SessionArena::new();
        let live = arena
            .open_json(&contract_fixture_json(), FontOpenOptions::live_editable(true))
            .unwrap();

        // Pre-fork edit on live: width of `A` = 610
        arena.set_drawing_width(live, "A", "A-reg", 610.0).unwrap();

        // Fork trial from live
        let trial = arena.copy_font(live, None).unwrap();

        // Post-fork edit on live: width of `A` = 720
        arena.set_drawing_width(live, "A", "A-reg", 720.0).unwrap();
        // Post-fork edit on trial: width of `V` = 580
        arena.set_drawing_width(trial, "V", "V-reg", 580.0).unwrap();

        // Promote trial onto live -> `V` updates to 580, while live's post-fork `A` (720) is NOT reverted to 610!
        let report = arena.apply_delta(live, trial).unwrap();
        assert!(report.modified_glyphs.contains("V"));
        assert!(!report.modified_glyphs.contains("A"));
        assert!((drawing_width(&arena, live, "V", "V-reg") - 580.0).abs() < 1e-6);
        assert!((drawing_width(&arena, live, "A", "A-reg") - 720.0).abs() < 1e-6);
    }

    #[test]
    fn cw6_copy_mutate_drop_cycles_keep_parent_chain_bounded() {
        let mut arena = SessionArena::new();
        let live = arena
            .open_json(&contract_fixture_json(), FontOpenOptions::live_editable(true))
            .unwrap();

        // Forking an empty delta must not add a FontParent::Layer wrapper.
        let empty_clone = arena.copy_font(live, None).unwrap();
        assert_eq!(arena.layer(live).unwrap().parent_chain_depth(), 0);
        assert_eq!(arena.layer(empty_clone).unwrap().parent_chain_depth(), 0);
        assert!(arena.drop_font(empty_clone));

        // Repeated copy -> mutate -> drop cycles must compact uniquely-owned parents.
        for i in 0..40 {
            let trial = arena.copy_font(live, None).unwrap();
            arena
                .set_drawing_width(trial, "V", "V-reg", 500.0 + i as f64)
                .unwrap();
            arena
                .set_drawing_width(live, "A", "A-reg", 600.0 + i as f64)
                .unwrap();
            if i % 2 == 0 {
                arena.apply_delta(live, trial).unwrap();
            }
            assert!(arena.drop_font(trial));
            assert_eq!(
                arena.layer(live).unwrap().parent_chain_depth(),
                0,
                "parent chain leaked at iteration {i}"
            );
        }
        assert!((drawing_width(&arena, live, "A", "A-reg") - 639.0).abs() < 1e-6);
        assert!((drawing_width(&arena, live, "V", "V-reg") - 538.0).abs() < 1e-6);
    }

    #[test]
    fn cw18_duplicate_glyph_remaps_bg_and_style_name_and_readonly_save() {
        let mut arena = SessionArena::new();
        let h = arena
            .open_json(&contract_fixture_json(), FontOpenOptions::live_editable(true))
            .unwrap();

        // 1. Add background drawing on `a-reg`, duplicate `a` -> `a.copy`
        let orig_bg_id = arena.add_background_drawing(h, "a", "a-reg").unwrap();
        arena.duplicate_glyph(h, "a", "a.copy").unwrap();
        let dup = arena.layer(h).unwrap().get_glyph("a.copy").unwrap();
        let dup_fg = dup.layers.iter().find(|l| !l.is_background).unwrap();
        let dup_bg = dup.layers.iter().find(|l| l.is_background).unwrap();
        assert_ne!(dup_bg.id.as_deref(), Some(orig_bg_id.as_str()));
        assert_eq!(dup_fg.background_layer_id, dup_bg.id);

        // 2. set_font_name accepts both `style_name` and `typographic_subfamily`
        arena
            .set_font_name(h, "typographic_subfamily", "dflt", Some("Medium".into()))
            .unwrap();
        assert_eq!(
            arena
                .layer(h)
                .unwrap()
                .names()
                .typographic_subfamily
                .get_default()
                .map(String::as_str),
            Some("Medium")
        );
        arena
            .set_font_name(h, "style_name", "dflt", Some("Bold".into()))
            .unwrap();
        assert_eq!(
            arena
                .layer(h)
                .unwrap()
                .names()
                .typographic_subfamily
                .get_default()
                .map(String::as_str),
            Some("Bold")
        );

        // 3. save_font in-place returns ReadOnly on read-only font
        let mut ro_opts = FontOpenOptions::live_editable(true);
        ro_opts.read_only = true;
        ro_opts.source_path = Some(std::path::PathBuf::from("/tmp/should-not-write.babelfont"));
        let ro = arena.open_json(&contract_fixture_json(), ro_opts).unwrap();
        let err = arena.save_font(ro, None).unwrap_err();
        assert!(matches!(err, CoreError::ReadOnly(_)));
    }

    #[cfg(all(feature = "compiler", feature = "shaping"))]
    #[test]
    fn cw18_compile_materialized_font_honors_subset_glyphs() {
        let mut arena = SessionArena::new();
        let h = arena
            .open_json(&contract_fixture_json(), FontOpenOptions::live_editable(true))
            .unwrap();
        let full_font = arena.materialize_font(h, None).unwrap();
        assert!(full_font.glyphs.get("V").is_some());

        let req = crate::compile::CompileRequest {
            subset_glyphs: Some(vec!["a".into()]),
            skip_features: true,
            ..Default::default()
        };
        let ttf = crate::compile::compile_materialized_font(full_font, &req).unwrap();
        let shaped_a = crate::shaping::shape_ttf_bytes(&ttf, "a", &[], &[]).unwrap();
        assert_eq!(shaped_a.len(), 1);
        assert_ne!(shaped_a[0].glyph_id, 0);
        // `V` was excluded by `subset_glyphs`, so shaping "V" maps to `.notdef` (gid 0)
        let shaped_v = crate::shaping::shape_ttf_bytes(&ttf, "V", &[], &[]).unwrap();
        assert_eq!(shaped_v.len(), 1);
        assert_eq!(shaped_v[0].glyph_id, 0);
    }
}
