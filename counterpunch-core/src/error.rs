//! Error types for `counterpunch-core`.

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
