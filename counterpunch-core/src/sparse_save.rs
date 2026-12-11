//! Sparse in-place package save planner for `.ufo`, `.designspace`, and `.glyphspackage`.
//!
//! Uses `FontLayer::dirty_report()` to identify the exact minimal set of files
//! to write or unlink so untouched files keep their contents and mtimes intact
//! for swift GUI editor reloads and clean git diffs.

use crate::layer::DirtyReport;
use serde::{Deserialize, Serialize};
use smol_str::SmolStr;

/// Package format family supported for sparse in-place saves.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum PackageFormat {
    Ufo,
    Designspace,
    GlyphsPackage,
}

/// Minimal file-level write/delete plan derived from a `DirtyReport`.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct SparseSavePlan {
    /// Glyph names whose `.glif` / `.glyph` files must be written.
    pub write_glyphs: Vec<SmolStr>,
    /// Glyph names whose `.glif` / `.glyph` files must be unlinked.
    pub delete_glyphs: Vec<SmolStr>,
    /// Metadata files (e.g. `fontinfo.plist`, `kerning.plist`, `groups.plist`,
    /// `features.fea`, `contents.plist`, `order.plist`) that must be rewritten.
    pub write_metadata_files: Vec<String>,
}

impl SparseSavePlan {
    pub fn is_empty(&self) -> bool {
        self.write_glyphs.is_empty()
            && self.delete_glyphs.is_empty()
            && self.write_metadata_files.is_empty()
    }
}

/// Compute the minimal set of package files to write/unlink for `dirty`.
pub fn plan_sparse_package_save(dirty: &DirtyReport, format: PackageFormat) -> SparseSavePlan {
    let mut plan = SparseSavePlan {
        write_glyphs: dirty.modified_glyphs.iter().cloned().collect(),
        delete_glyphs: dirty.deleted_glyphs.iter().cloned().collect(),
        write_metadata_files: Vec::new(),
    };

    match format {
        PackageFormat::GlyphsPackage => {
            if dirty.glyph_order_dirty
                || !dirty.modified_glyphs.is_empty()
                || !dirty.deleted_glyphs.is_empty()
            {
                plan.write_metadata_files.push("order.plist".to_string());
            }
            if dirty.font_info_dirty
                || dirty.names_dirty
                || dirty.stations_dirty
                || dirty.axes_dirty
                || dirty.instances_dirty
                || dirty.features_dirty
                || dirty.kerning_groups_dirty
                || dirty.format_specific_dirty
            {
                plan.write_metadata_files.push("fontinfo.plist".to_string());
            }
        }
        PackageFormat::Ufo | PackageFormat::Designspace => {
            if dirty.glyph_order_dirty
                || !dirty.modified_glyphs.is_empty()
                || !dirty.deleted_glyphs.is_empty()
            {
                plan.write_metadata_files
                    .push("glyphs/contents.plist".to_string());
                plan.write_metadata_files.push("lib.plist".to_string());
            }
            if dirty.font_info_dirty || dirty.names_dirty || dirty.stations_dirty {
                plan.write_metadata_files.push("fontinfo.plist".to_string());
            }
            if dirty.stations_dirty {
                plan.write_metadata_files.push("kerning.plist".to_string());
            }
            if dirty.kerning_groups_dirty {
                plan.write_metadata_files.push("groups.plist".to_string());
            }
            if dirty.features_dirty {
                plan.write_metadata_files.push("features.fea".to_string());
            }
            if matches!(format, PackageFormat::Designspace)
                && (dirty.axes_dirty || dirty.stations_dirty || dirty.instances_dirty)
            {
                plan.write_metadata_files.push("designspace".to_string());
            }
        }
    }

    plan
}
