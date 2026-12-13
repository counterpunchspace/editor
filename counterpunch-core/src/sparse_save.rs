//! Sparse in-place package save planner and writer for `.ufo`, `.designspace`,
//! and `.glyphspackage`.
//!
//! Uses `FontLayer::dirty_report()` to identify the exact minimal set of files
//! to write or unlink so untouched files keep their contents and mtimes intact
//! for swift GUI editor reloads and clean git diffs.

use crate::error::{CoreError, CoreResult};
use crate::layer::DirtyReport;
use babelfont::Font;
use serde::{Deserialize, Serialize};
use smol_str::SmolStr;
use std::collections::HashSet;
use std::fs;
use std::path::Path;

/// Package format family supported for sparse in-place saves.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum PackageFormat {
    Ufo,
    Designspace,
    GlyphsPackage,
}

impl PackageFormat {
    /// Detect package format from a filesystem path extension.
    pub fn from_path(path: &Path) -> Option<Self> {
        let ext = path.extension()?.to_str()?.to_ascii_lowercase();
        match ext.as_str() {
            "ufo" => Some(Self::Ufo),
            "designspace" => Some(Self::Designspace),
            "glyphspackage" => Some(Self::GlyphsPackage),
            _ => None,
        }
    }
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
            if dirty.format_specific_dirty
                && !plan.write_metadata_files.iter().any(|f| f == "lib.plist")
            {
                plan.write_metadata_files.push("lib.plist".to_string());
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

/// Perform a sparse in-place package save onto `target_dir` (an existing `.ufo` or
/// `.glyphspackage` directory) by staging via `babelfont::Font::save` and syncing
/// **only** files whose content changed or were deleted—guaranteeing 100% format
/// fidelity while leaving every untouched `.glif` / `.glyph` file's bytes and
/// mtime completely undisturbed.
pub fn save_package_sparse_in_place(
    font: &Font,
    dirty: &DirtyReport,
    target_dir: &Path,
) -> CoreResult<SparseSavePlan> {
    let format = PackageFormat::from_path(target_dir).ok_or_else(|| {
        CoreError::Io(format!(
            "Not a supported package format: {}",
            target_dir.display()
        ))
    })?;
    let plan = plan_sparse_package_save(dirty, format);
    if plan.is_empty() {
        return Ok(plan);
    }

    let parent = target_dir.parent().unwrap_or_else(|| Path::new("."));
    let ext = target_dir
        .extension()
        .and_then(|s| s.to_str())
        .unwrap_or("ufo");
    let stage_name = format!(".cp-sparse-stage-{}.{}", uuid::Uuid::new_v4(), ext);
    let stage_dir = parent.join(stage_name);

    let save_res = font
        .save(&stage_dir)
        .map_err(|e| CoreError::Io(format!("Failed to stage package save: {e:?}")));
    if let Err(err) = save_res {
        let _ = fs::remove_dir_all(&stage_dir);
        return Err(err);
    }

    let sync_res = sync_changed_files_only(&stage_dir, target_dir);
    let _ = fs::remove_dir_all(&stage_dir);
    sync_res?;
    Ok(plan)
}

/// Recursively sync `src_dir` -> `dst_dir`, writing a file ONLY if it does not
/// exist or its byte contents differ, and removing files present in `dst_dir`
/// that no longer exist in `src_dir`. Untouched files keep their exact mtime!
fn sync_changed_files_only(src_dir: &Path, dst_dir: &Path) -> CoreResult<()> {
    fs::create_dir_all(dst_dir)
        .map_err(|e| CoreError::Io(format!("create_dir_all {}: {e}", dst_dir.display())))?;

    let mut src_names = HashSet::new();
    for entry in fs::read_dir(src_dir)
        .map_err(|e| CoreError::Io(format!("read_dir {}: {e}", src_dir.display())))?
    {
        let entry = entry.map_err(|e| CoreError::Io(e.to_string()))?;
        let name = entry.file_name();
        src_names.insert(name.clone());
        let src_path = entry.path();
        let dst_path = dst_dir.join(&name);

        if src_path.is_dir() {
            sync_changed_files_only(&src_path, &dst_path)?;
        } else {
            let new_bytes = fs::read(&src_path)
                .map_err(|e| CoreError::Io(format!("read {}: {e}", src_path.display())))?;
            let unchanged = fs::read(&dst_path)
                .map(|old| old == new_bytes)
                .unwrap_or(false);
            if !unchanged {
                fs::write(&dst_path, &new_bytes)
                    .map_err(|e| CoreError::Io(format!("write {}: {e}", dst_path.display())))?;
            }
        }
    }

    // Remove deleted files/directories
    for entry in fs::read_dir(dst_dir)
        .map_err(|e| CoreError::Io(format!("read_dir {}: {e}", dst_dir.display())))?
    {
        let entry = entry.map_err(|e| CoreError::Io(e.to_string()))?;
        let name = entry.file_name();
        if !src_names.contains(&name) {
            let dst_path = entry.path();
            if dst_path.is_dir() {
                fs::remove_dir_all(&dst_path).map_err(|e| {
                    CoreError::Io(format!("remove_dir_all {}: {e}", dst_path.display()))
                })?;
            } else {
                fs::remove_file(&dst_path).map_err(|e| {
                    CoreError::Io(format!("remove_file {}: {e}", dst_path.display()))
                })?;
            }
        }
    }

    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn plan_sparse_package_save_includes_lib_plist_for_format_specific_dirty() {
        let mut dirty = DirtyReport::default();
        dirty.format_specific_dirty = true;

        for format in [PackageFormat::Ufo, PackageFormat::Designspace] {
            let plan = plan_sparse_package_save(&dirty, format);
            assert_eq!(plan.write_metadata_files, vec!["lib.plist".to_string()]);
        }

        // Must not duplicate `lib.plist` when `glyph_order_dirty` also requests it.
        dirty.glyph_order_dirty = true;
        for format in [PackageFormat::Ufo, PackageFormat::Designspace] {
            let plan = plan_sparse_package_save(&dirty, format);
            assert_eq!(
                plan.write_metadata_files
                    .iter()
                    .filter(|f| f.as_str() == "lib.plist")
                    .count(),
                1
            );
        }
    }
}
