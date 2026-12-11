//! Pure-Rust core for Counterpunch: font object model, layered `FontDelta`
//! copy-on-write arena, domain invariants, recomposition, and compilation.
//!
//! Target-agnostic: contains no `wasm-bindgen` and no `pyo3` bindings.

/// Returns the crate version string for workspace smoke verification.
pub fn core_version() -> &'static str {
    env!("CARGO_PKG_VERSION")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn workspace_scaffold_smoke() {
        assert!(!core_version().is_empty());
    }
}
