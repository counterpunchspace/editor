//! Stable handle types and open options.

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
