//! Stable handle types, open options, and change-operation records.

use serde::{Deserialize, Serialize};
use smol_str::SmolStr;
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
    /// Whether mutations emit `ChangeOp` records for sync / UI listeners.
    pub track_changes: bool,
    /// Optional source file or package directory on disk (used for sparse saves).
    pub source_path: Option<PathBuf>,
}

impl FontOpenOptions {
    /// Default options for an editable live font with automatics enabled.
    pub fn live_editable(automatics: bool) -> Self {
        Self {
            automatics,
            read_only: false,
            track_changes: true,
            source_path: None,
        }
    }

    /// Options for a speculative in-memory clone (`track_changes = false`).
    pub fn speculative_clone(automatics: bool) -> Self {
        Self {
            automatics,
            read_only: false,
            track_changes: false,
            source_path: None,
        }
    }

    /// Options for a cloud-backed font (automatics are mandatory).
    pub fn cloud(read_only: bool) -> Self {
        Self {
            automatics: true,
            read_only,
            track_changes: !read_only,
            source_path: None,
        }
    }
}

/// Structured mutation emitted by `SessionArena` when `track_changes` is enabled.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub enum ChangeOp {
    /// A glyph was added, modified, or recomposed.
    GlyphChanged {
        glyph_name: SmolStr,
        drawing_ids: Vec<String>,
    },
    /// A glyph was deleted from the font.
    GlyphDeleted { glyph_name: SmolStr },
    /// A glyph was renamed.
    GlyphRenamed {
        old_name: SmolStr,
        new_name: SmolStr,
    },
    /// Station metadata, metrics, or kerning changed.
    StationChanged { station_id: String },
    /// Font-level kerning groups changed.
    KerningGroupsChanged,
    /// OpenType feature code, classes, or prefixes changed.
    FeaturesChanged,
    /// Font-level metadata (names, upm, axes, instances, format_specific) changed.
    FontInfoChanged,
}

/// Generates a new stable UUID v4 identifier for drawings, shapes, nodes, anchors, or guides.
pub fn generate_stable_id() -> String {
    uuid::Uuid::new_v4().to_string()
}
