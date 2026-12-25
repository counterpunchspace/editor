//! Surgical binary TTF table patching for live outline/width editing.
//!
//! Instead of re-running full `fontc` across the entire editing subset (rebuilding
//! `GSUB`, `GPOS`, `GDEF`, `cmap`, `fvar`, `avar`, `STAT`, `name`, `OS/2`, `post`,
//! and every untouched glyph's `glyf`/`gvar`/`hmtx`), this module splices only the
//! 1–4 dirty glyphs' `glyf`, `loca`, `gvar`, and `hmtx` records from a tiny mini-TTF
//! into the cached full-subset TTF while copying all other tables verbatim.

use std::borrow::Cow;
use std::collections::HashMap;

use read_fonts::{tables::variations::DeltaSetIndex, types::Tag, FontRef, TableProvider};
use smol_str::SmolStr;
use write_fonts::{
    tables::{
        hvar::Hvar,
        variations::{
            ivs_builder::VariationStoreBuilder, DeltaSetIndexMap, RegionAxisCoordinates,
            VariationRegion,
        },
    },
    FontBuilder,
};

const TAG_GLYF: Tag = Tag::new(b"glyf");
const TAG_LOCA: Tag = Tag::new(b"loca");
const TAG_GVAR: Tag = Tag::new(b"gvar");
const TAG_HMTX: Tag = Tag::new(b"hmtx");
const TAG_HHEA: Tag = Tag::new(b"hhea");
const TAG_HEAD: Tag = Tag::new(b"head");
const TAG_MAXP: Tag = Tag::new(b"maxp");
const TAG_HVAR: Tag = Tag::new(b"HVAR");
const TAG_FVAR: Tag = Tag::new(b"fvar");
const TAG_GPOS: Tag = Tag::new(b"GPOS");
const TAG_GDEF: Tag = Tag::new(b"GDEF");
const TAG_CMAP: Tag = Tag::new(b"cmap");
const TAG_POST: Tag = Tag::new(b"post");

// Composite glyph flags (OpenType glyf specification)
const ARG_1_AND_2_ARE_WORDS: u16 = 0x0001;
const WE_HAVE_A_SCALE: u16 = 0x0008;
const MORE_COMPONENTS: u16 = 0x0020;
const WE_HAVE_AN_X_AND_Y_SCALE: u16 = 0x0040;
const WE_HAVE_A_TWO_BY_TWO: u16 = 0x0080;

// gvar TupleVariationHeader flags
const EMBEDDED_PEAK_TUPLE: u16 = 0x8000;
const INTERMEDIATE_REGION: u16 = 0x4000;
const TUPLE_INDEX_MASK: u16 = 0x0FFF;

/// Extract the glyph name order from a compiled TTF's `post` table.
pub fn extract_ttf_glyph_order(ttf_bytes: &[u8]) -> Option<Vec<SmolStr>> {
    let font = FontRef::new(ttf_bytes).ok()?;
    let num_glyphs = font.maxp().ok()?.num_glyphs() as usize;
    let post = font.post().ok()?;
    let mut order = Vec::with_capacity(num_glyphs);
    for gid in 0..num_glyphs {
        let name = post.glyph_name(read_fonts::types::GlyphId16::new(gid as u16))?;
        order.push(SmolStr::from(name));
    }
    Some(order)
}

/// Splice `dirty_glyph_names` from `mini_ttf` into `base_ttf`, copying all
/// layout/metadata tables (`GSUB`, `GPOS`, `GDEF`, `cmap`, `fvar`, `avar`,
/// `STAT`, `name`, `OS/2`, `post`, `HVAR`, `MVAR`, etc.) verbatim.
///
/// Returns `None` if any structural precondition is not met (caller falls back
/// cleanly to full `compile_filtered`).
#[cfg(test)]
pub fn splice_glyphs_into_ttf(
    base_ttf: &[u8],
    base_glyph_order: &[SmolStr],
    mini_ttf: &[u8],
    dirty_glyph_names: &[SmolStr],
) -> Option<Vec<u8>> {
    splice_glyphs_into_ttf_with_gid_map(
        base_ttf,
        base_glyph_order,
        None,
        mini_ttf,
        dirty_glyph_names,
    )
}

/// Splice `dirty_glyph_names` from `mini_ttf` into `base_ttf`, optionally
/// reusing a precomputed `base_name_to_gid` map from `CompiledTtfCacheEntry`
/// to avoid hashing all `base_glyph_order` entries on every 60 fps drag frame.
pub fn splice_glyphs_into_ttf_with_gid_map(
    base_ttf: &[u8],
    base_glyph_order: &[SmolStr],
    cached_base_name_to_gid: Option<&HashMap<SmolStr, u16>>,
    mini_ttf: &[u8],
    dirty_glyph_names: &[SmolStr],
) -> Option<Vec<u8>> {
    splice_and_append_glyphs_into_ttf_inner(
        base_ttf,
        base_glyph_order,
        cached_base_name_to_gid,
        mini_ttf,
        dirty_glyph_names,
        &[],
    )
    .map(|(bytes, _)| bytes)
}

/// Splice `dirty_glyph_names` from `mini_ttf` into `base_ttf` AND append
/// `appended_glyph_names` at GIDs `N..N+k-1` (keeping existing GIDs `0..N-1` —
/// and therefore `GSUB`, `GPOS`, `GDEF` — 100% invariant).
///
/// Updates `glyf`, `loca`, `gvar`, `hmtx`, `hhea`, `HVAR`, `maxp`, `head`, and
/// `post` (v2.0). Returns `None` (fail-closed) if any table structure does not
/// cleanly support appending so callers fall back to full `fontc`.
pub fn splice_and_append_glyphs_into_ttf(
    base_ttf: &[u8],
    base_glyph_order: &[SmolStr],
    cached_base_name_to_gid: Option<&HashMap<SmolStr, u16>>,
    mini_ttf: &[u8],
    dirty_glyph_names: &[SmolStr],
    appended_glyph_names: &[SmolStr],
) -> Option<(Vec<u8>, Vec<SmolStr>)> {
    splice_and_append_glyphs_into_ttf_inner(
        base_ttf,
        base_glyph_order,
        cached_base_name_to_gid,
        mini_ttf,
        dirty_glyph_names,
        appended_glyph_names,
    )
}

fn splice_and_append_glyphs_into_ttf_inner(
    base_ttf: &[u8],
    base_glyph_order: &[SmolStr],
    cached_base_name_to_gid: Option<&HashMap<SmolStr, u16>>,
    mini_ttf: &[u8],
    dirty_glyph_names: &[SmolStr],
    appended_glyph_names: &[SmolStr],
) -> Option<(Vec<u8>, Vec<SmolStr>)> {
    if dirty_glyph_names.is_empty() && appended_glyph_names.is_empty() {
        return None;
    }

    let base_font = FontRef::new(base_ttf).ok()?;
    let mini_font = FontRef::new(mini_ttf).ok()?;

    let base_num_glyphs = base_font.maxp().ok()?.num_glyphs() as usize;
    if base_num_glyphs != base_glyph_order.len() {
        return None;
    }

    let owned_base_name_to_gid: Option<HashMap<&str, u16>> = if cached_base_name_to_gid.is_some() {
        None
    } else {
        Some(
            base_glyph_order
                .iter()
                .enumerate()
                .map(|(idx, name)| (name.as_str(), idx as u16))
                .collect(),
        )
    };
    let lookup_base_gid = |name: &str| -> Option<u16> {
        if let Some(map) = cached_base_name_to_gid {
            map.get(name).copied()
        } else {
            owned_base_name_to_gid
                .as_ref()
                .and_then(|map| map.get(name).copied())
        }
    };

    // Single-pass extraction from the already-parsed `mini_font`.
    let mini_num_glyphs = mini_font.maxp().ok()?.num_glyphs() as usize;
    let mini_post = mini_font.post().ok()?;
    let mut mini_name_to_gid: HashMap<&str, u16> = HashMap::with_capacity(mini_num_glyphs);
    // Map every mini GID -> base/appended GID (needed for remapping composite component refs).
    let mut mini_to_base_gid: HashMap<u16, u16> = HashMap::with_capacity(mini_num_glyphs);
    for mini_gid in 0..mini_num_glyphs {
        let name = mini_post.glyph_name(read_fonts::types::GlyphId16::new(mini_gid as u16))?;
        mini_name_to_gid.insert(name, mini_gid as u16);
        if let Some(base_gid) = lookup_base_gid(name) {
            mini_to_base_gid.insert(mini_gid as u16, base_gid);
        }
    }

    // Build extended glyph order if appending new GIDs at N..N+k-1.
    let mut extended_glyph_order: Vec<SmolStr> = if appended_glyph_names.is_empty() {
        Vec::new()
    } else {
        let mut v = Vec::with_capacity(base_num_glyphs + appended_glyph_names.len());
        v.extend_from_slice(base_glyph_order);
        v
    };
    let mut appended_name_to_gid: HashMap<&str, u16> =
        HashMap::with_capacity(appended_glyph_names.len());
    let mut dirty_base_to_mini: HashMap<u16, u16> =
        HashMap::with_capacity(dirty_glyph_names.len() + appended_glyph_names.len());

    for name in appended_glyph_names {
        if lookup_base_gid(name.as_str()).is_some()
            || appended_name_to_gid.contains_key(name.as_str())
        {
            continue;
        }
        let &mini_gid = mini_name_to_gid.get(name.as_str())?;
        let new_gid = u16::try_from(extended_glyph_order.len()).ok()?;
        extended_glyph_order.push(name.clone());
        appended_name_to_gid.insert(name.as_str(), new_gid);
        mini_to_base_gid.insert(mini_gid, new_gid);
        dirty_base_to_mini.insert(new_gid, mini_gid);
    }

    let new_num_glyphs = if extended_glyph_order.is_empty() {
        base_num_glyphs
    } else {
        extended_glyph_order.len()
    };
    let did_append = new_num_glyphs > base_num_glyphs;

    // Map dirty base GID -> mini GID.
    for name in dirty_glyph_names {
        let base_gid = lookup_base_gid(name.as_str())
            .or_else(|| appended_name_to_gid.get(name.as_str()).copied())?;
        let &mini_gid = mini_name_to_gid.get(name.as_str())?;
        dirty_base_to_mini.insert(base_gid, mini_gid);
    }

    // 1. Read hmtx tables (HVAR advance-width deltas are spliced in step 4b below).
    let base_hmtx_raw = base_font.table_data(TAG_HMTX)?.as_bytes();
    let mini_hmtx_raw = mini_font.table_data(TAG_HMTX)?.as_bytes();
    let base_num_h_metrics = base_font.hhea().ok()?.number_of_h_metrics() as usize;
    let mini_num_h_metrics = mini_font.hhea().ok()?.number_of_h_metrics() as usize;

    // 2. Rebuild glyf + loca (long 32-bit offsets).
    let (new_glyf, new_loca) = splice_glyf_and_loca(
        &base_font,
        &mini_font,
        base_num_glyphs,
        new_num_glyphs,
        &dirty_base_to_mini,
        &mini_to_base_gid,
    )?;

    // 3. Rebuild hmtx + hhea.
    let (new_hmtx, new_hhea) = splice_hmtx_and_hhea(
        &base_font,
        &mini_font,
        base_hmtx_raw,
        base_num_h_metrics,
        mini_hmtx_raw,
        mini_num_h_metrics,
        new_num_glyphs,
        &dirty_base_to_mini,
    )?;

    let base_is_variable = base_font.table_data(TAG_FVAR).is_some();
    let mini_is_variable = mini_font.table_data(TAG_FVAR).is_some();
    if base_is_variable != mini_is_variable {
        return None;
    }

    // 4. Rebuild gvar if present in base_font.
    let new_gvar = match (
        base_font.table_data(TAG_GVAR),
        mini_font.table_data(TAG_GVAR),
    ) {
        (Some(base_gvar), Some(mini_gvar)) => Some(splice_gvar(
            base_gvar.as_bytes(),
            Some(mini_gvar.as_bytes()),
            base_num_glyphs,
            new_num_glyphs,
            &dirty_base_to_mini,
        )?),
        (Some(base_gvar), None) if base_is_variable => Some(splice_gvar(
            base_gvar.as_bytes(),
            None,
            base_num_glyphs,
            new_num_glyphs,
            &dirty_base_to_mini,
        )?),
        (None, None) => None,
        _ => return None,
    };

    // 4b. Rebuild HVAR if present in base_font.
    let new_hvar = match (
        base_font.table_data(TAG_HVAR),
        mini_font.table_data(TAG_HVAR),
    ) {
        (Some(_), Some(_)) => splice_hvar(
            &base_font,
            Some(&mini_font),
            base_num_glyphs,
            new_num_glyphs,
            &dirty_base_to_mini,
        )?,
        (Some(_), None) if base_is_variable => splice_hvar(
            &base_font,
            None,
            base_num_glyphs,
            new_num_glyphs,
            &dirty_base_to_mini,
        )?,
        (None, None) => None,
        _ => return None,
    };

    // 4c. Rebuild post (v2.0) when new GIDs were appended.
    let new_post = if did_append {
        let base_post_raw = base_font.table_data(TAG_POST)?.as_bytes();
        if base_post_raw.len() < 34 || read_u32_be(base_post_raw, 0)? != 0x0002_0000 {
            return None;
        }
        let post_table = write_fonts::tables::post::Post::new_v2(
            extended_glyph_order.iter().map(SmolStr::as_str),
        );
        let mut post_bytes = write_fonts::dump_table(&post_table).ok()?;
        if post_bytes.len() < 34 {
            return None;
        }
        // Preserve base post header fields (italicAngle..maxMemType1) verbatim.
        post_bytes[4..32].copy_from_slice(&base_post_raw[4..32]);
        Some(post_bytes)
    } else {
        None
    };

    // 5. Patch head (indexToLocFormat = 1, checkSumAdjustment = 0 for FontBuilder,
    //    monotonic bbox merge) and maxp.
    let mut new_head = base_font.table_data(TAG_HEAD)?.as_bytes().to_vec();
    let mini_head = mini_font.table_data(TAG_HEAD)?.as_bytes();
    if new_head.len() < 54 || mini_head.len() < 54 {
        return None;
    }
    new_head[8..12].copy_from_slice(&0u32.to_be_bytes());
    new_head[20..36].fill(0);
    new_head[50..52].copy_from_slice(&1u16.to_be_bytes());
    for (offset, is_max) in [(36usize, false), (38, false), (40, true), (42, true)] {
        let b = read_i16_be(&new_head, offset)?;
        let m = read_i16_be(mini_head, offset)?;
        let merged = if is_max { b.max(m) } else { b.min(m) };
        new_head[offset..offset + 2].copy_from_slice(&merged.to_be_bytes());
    }

    let new_maxp = merge_maxp(
        base_font.table_data(TAG_MAXP)?.as_bytes(),
        mini_font.table_data(TAG_MAXP)?.as_bytes(),
        u16::try_from(new_num_glyphs).ok()?,
    )?;

    // 6. Assemble output TTF, copying all other tables verbatim.
    let mut builder = FontBuilder::new();
    builder.add_raw(TAG_GLYF, new_glyf);
    builder.add_raw(TAG_LOCA, new_loca);
    builder.add_raw(TAG_HMTX, new_hmtx);
    builder.add_raw(TAG_HHEA, new_hhea);
    builder.add_raw(TAG_HEAD, new_head);
    builder.add_raw(TAG_MAXP, new_maxp);
    if let Some(gvar_bytes) = new_gvar {
        builder.add_raw(TAG_GVAR, gvar_bytes);
    }
    if let Some(hvar_bytes) = new_hvar {
        builder.add_raw(TAG_HVAR, hvar_bytes);
    }
    if let Some(post_bytes) = new_post {
        builder.add_raw(TAG_POST, post_bytes);
    }
    builder.copy_missing_tables(base_font);
    Some((builder.build(), extended_glyph_order))
}

fn read_u16_be(bytes: &[u8], offset: usize) -> Option<u16> {
    let end = offset.checked_add(2)?;
    let slice = bytes.get(offset..end)?;
    Some(u16::from_be_bytes([slice[0], slice[1]]))
}

fn read_i16_be(bytes: &[u8], offset: usize) -> Option<i16> {
    let end = offset.checked_add(2)?;
    let slice = bytes.get(offset..end)?;
    Some(i16::from_be_bytes([slice[0], slice[1]]))
}

fn read_u32_be(bytes: &[u8], offset: usize) -> Option<u32> {
    let end = offset.checked_add(4)?;
    let slice = bytes.get(offset..end)?;
    Some(u32::from_be_bytes([slice[0], slice[1], slice[2], slice[3]]))
}

fn read_hmtx_entry(hmtx: &[u8], num_h_metrics: usize, gid: u16) -> Option<(u16, i16)> {
    if num_h_metrics == 0 {
        return None;
    }
    let g = gid as usize;
    if g < num_h_metrics {
        let off = g * 4;
        Some((read_u16_be(hmtx, off)?, read_i16_be(hmtx, off + 2)?))
    } else {
        let adv = read_u16_be(hmtx, (num_h_metrics - 1) * 4)?;
        let lsb_off = num_h_metrics * 4 + (g - num_h_metrics) * 2;
        Some((adv, read_i16_be(hmtx, lsb_off)?))
    }
}

fn splice_hmtx_and_hhea(
    base_font: &FontRef<'_>,
    mini_font: &FontRef<'_>,
    base_hmtx: &[u8],
    base_num_h_metrics: usize,
    mini_hmtx: &[u8],
    mini_num_h_metrics: usize,
    num_glyphs: usize,
    dirty_base_to_mini: &HashMap<u16, u16>,
) -> Option<(Vec<u8>, Vec<u8>)> {
    let mut new_hmtx = Vec::with_capacity(num_glyphs * 4);
    let mut max_adv = 0u16;
    for gid in 0..num_glyphs {
        let gid16 = gid as u16;
        let (adv, lsb) = if let Some(&mini_gid) = dirty_base_to_mini.get(&gid16) {
            read_hmtx_entry(mini_hmtx, mini_num_h_metrics, mini_gid)?
        } else {
            read_hmtx_entry(base_hmtx, base_num_h_metrics, gid16)?
        };
        if adv > max_adv {
            max_adv = adv;
        }
        new_hmtx.extend_from_slice(&adv.to_be_bytes());
        new_hmtx.extend_from_slice(&lsb.to_be_bytes());
    }

    let mut new_hhea = base_font.table_data(TAG_HHEA)?.as_bytes().to_vec();
    let mini_hhea = mini_font.table_data(TAG_HHEA)?.as_bytes();
    if new_hhea.len() < 36 || mini_hhea.len() < 36 {
        return None;
    }
    // `max_adv` is the exact maximum across all `0..num_glyphs` written into
    // `new_hmtx`, so narrowing the widest glyph stays exact vs full fontc.
    new_hhea[10..12].copy_from_slice(&max_adv.to_be_bytes());
    new_hhea[34..36].copy_from_slice(&(num_glyphs as u16).to_be_bytes());
    Some((new_hmtx, new_hhea))
}

fn parse_loca_offsets(font: &FontRef<'_>, num_glyphs: usize) -> Option<Vec<usize>> {
    let head = font.head().ok()?;
    let loca_bytes = font.table_data(TAG_LOCA)?.as_bytes();
    let is_long = head.index_to_loc_format() == 1;
    let count = num_glyphs + 1;
    let mut offsets = Vec::with_capacity(count);
    if is_long {
        if loca_bytes.len() < count * 4 {
            return None;
        }
        for i in 0..count {
            offsets.push(read_u32_be(loca_bytes, i * 4)? as usize);
        }
    } else {
        if loca_bytes.len() < count * 2 {
            return None;
        }
        for i in 0..count {
            offsets.push((read_u16_be(loca_bytes, i * 2)? as usize) * 2);
        }
    }
    Some(offsets)
}

fn remap_composite_glyf_record<'a>(
    record: &'a [u8],
    mini_to_base_gid: &HashMap<u16, u16>,
) -> Option<Cow<'a, [u8]>> {
    if record.len() < 10 {
        return Some(Cow::Borrowed(record));
    }
    let num_contours = read_i16_be(record, 0)?;
    if num_contours >= 0 {
        return Some(Cow::Borrowed(record));
    }
    // Composite glyph: walk component records starting at offset 10.
    let mut out = record.to_vec();
    let mut pos = 10usize;
    loop {
        let flags = read_u16_be(&out, pos)?;
        let mini_comp_gid = read_u16_be(&out, pos + 2)?;
        let &base_comp_gid = mini_to_base_gid.get(&mini_comp_gid)?;
        out[pos + 2..pos + 4].copy_from_slice(&base_comp_gid.to_be_bytes());
        pos += 4;
        pos += if (flags & ARG_1_AND_2_ARE_WORDS) != 0 {
            4
        } else {
            2
        };
        if (flags & WE_HAVE_A_SCALE) != 0 {
            pos += 2;
        } else if (flags & WE_HAVE_AN_X_AND_Y_SCALE) != 0 {
            pos += 4;
        } else if (flags & WE_HAVE_A_TWO_BY_TWO) != 0 {
            pos += 8;
        }
        if pos > out.len() {
            return None;
        }
        if (flags & MORE_COMPONENTS) == 0 {
            break;
        }
    }
    Some(Cow::Owned(out))
}

fn splice_glyf_and_loca(
    base_font: &FontRef<'_>,
    mini_font: &FontRef<'_>,
    base_num_glyphs: usize,
    new_num_glyphs: usize,
    dirty_base_to_mini: &HashMap<u16, u16>,
    mini_to_base_gid: &HashMap<u16, u16>,
) -> Option<(Vec<u8>, Vec<u8>)> {
    let base_glyf = base_font.table_data(TAG_GLYF)?.as_bytes();
    let mini_glyf = mini_font.table_data(TAG_GLYF)?.as_bytes();
    let base_offsets = parse_loca_offsets(base_font, base_num_glyphs)?;
    let mini_num_glyphs = mini_font.maxp().ok()?.num_glyphs() as usize;
    let mini_offsets = parse_loca_offsets(mini_font, mini_num_glyphs)?;

    let mut new_glyf = Vec::with_capacity(base_glyf.len() + 1024);
    let mut new_loca = Vec::with_capacity((new_num_glyphs + 1) * 4);

    for gid in 0..new_num_glyphs {
        let loca_off = u32::try_from(new_glyf.len()).ok()?;
        new_loca.extend_from_slice(&loca_off.to_be_bytes());
        if let Some(&mini_gid) = dirty_base_to_mini.get(&(gid as u16)) {
            let m = mini_gid as usize;
            let start = *mini_offsets.get(m)?;
            let end = *mini_offsets.get(m + 1)?;
            let raw = mini_glyf.get(start..end)?;
            if !raw.is_empty() {
                let remapped = remap_composite_glyf_record(raw, mini_to_base_gid)?;
                new_glyf.extend_from_slice(&remapped);
                while new_glyf.len() % 4 != 0 {
                    new_glyf.push(0);
                }
            }
        } else {
            let start = *base_offsets.get(gid)?;
            let end = *base_offsets.get(gid + 1)?;
            let raw = base_glyf.get(start..end)?;
            if !raw.is_empty() {
                new_glyf.extend_from_slice(raw);
                while new_glyf.len() % 4 != 0 {
                    new_glyf.push(0);
                }
            }
        }
    }
    let final_loca_off = u32::try_from(new_glyf.len()).ok()?;
    new_loca.extend_from_slice(&final_loca_off.to_be_bytes());

    // OpenType spec requires a non-empty glyf table (at least 1 byte when all glyphs empty).
    if new_glyf.is_empty() {
        new_glyf.push(0);
    }

    Some((new_glyf, new_loca))
}

struct ParsedGvar<'a> {
    axis_count: usize,
    shared_tuple_count: usize,
    shared_tuples_raw: &'a [u8],
    glyph_offsets: Vec<usize>,
    data_array: &'a [u8],
}

fn parse_gvar(bytes: &[u8]) -> Option<ParsedGvar<'_>> {
    if bytes.len() < 20 {
        return None;
    }
    let major = read_u16_be(bytes, 0)?;
    let minor = read_u16_be(bytes, 2)?;
    if major != 1 || minor != 0 {
        return None;
    }
    let axis_count = read_u16_be(bytes, 4)? as usize;
    let shared_tuple_count = read_u16_be(bytes, 6)? as usize;
    let shared_tuples_offset = read_u32_be(bytes, 8)? as usize;
    let glyph_count = read_u16_be(bytes, 12)? as usize;
    let flags = read_u16_be(bytes, 14)?;
    let data_array_offset = read_u32_be(bytes, 16)? as usize;

    let shared_len = shared_tuple_count.checked_mul(axis_count)?.checked_mul(2)?;
    let shared_end = shared_tuples_offset.checked_add(shared_len)?;
    let shared_tuples_raw = bytes.get(shared_tuples_offset..shared_end)?;
    let data_array = bytes.get(data_array_offset..)?;

    let is_long = (flags & 1) != 0;
    let count = glyph_count + 1;
    let mut glyph_offsets = Vec::with_capacity(count);
    let offsets_start = 20usize;
    if is_long {
        for i in 0..count {
            glyph_offsets.push(read_u32_be(bytes, offsets_start + i * 4)? as usize);
        }
    } else {
        for i in 0..count {
            glyph_offsets.push((read_u16_be(bytes, offsets_start + i * 2)? as usize) * 2);
        }
    }

    Some(ParsedGvar {
        axis_count,
        shared_tuple_count,
        shared_tuples_raw,
        glyph_offsets,
        data_array,
    })
}

fn rewrite_gvar_glyph_data(
    mini_data: &[u8],
    axis_count: usize,
    mini_shared_tuples: &[u8],
    base_shared_map: &HashMap<&[u8], u16>,
) -> Option<Vec<u8>> {
    if mini_data.is_empty() {
        return Some(Vec::new());
    }
    if mini_data.len() < 4 {
        return None;
    }
    let tuple_var_count_raw = read_u16_be(mini_data, 0)?;
    let orig_data_offset = read_u16_be(mini_data, 2)? as usize;
    if orig_data_offset > mini_data.len() {
        return None;
    }
    let tuple_count = (tuple_var_count_raw & TUPLE_INDEX_MASK) as usize;
    let tuple_bytes = axis_count.checked_mul(2)?;

    let mut new_headers = Vec::with_capacity(orig_data_offset);
    let mut pos = 4usize;

    for _ in 0..tuple_count {
        let var_data_size = read_u16_be(mini_data, pos)?;
        let mut tuple_index = read_u16_be(mini_data, pos.checked_add(2)?)?;
        pos = pos.checked_add(4)?;

        let has_embedded_peak = (tuple_index & EMBEDDED_PEAK_TUPLE) != 0;
        let has_intermediate = (tuple_index & INTERMEDIATE_REGION) != 0;

        let peak_slice: Option<&[u8]> = if has_embedded_peak {
            let peak_end = pos.checked_add(tuple_bytes)?;
            let s = mini_data.get(pos..peak_end)?;
            pos = peak_end;
            Some(s)
        } else {
            let shared_idx = (tuple_index & TUPLE_INDEX_MASK) as usize;
            let start = shared_idx.checked_mul(tuple_bytes)?;
            let end = start.checked_add(tuple_bytes)?;
            let mini_peak = mini_shared_tuples.get(start..end)?;
            if let Some(&base_idx) = base_shared_map.get(mini_peak) {
                tuple_index = (tuple_index & !TUPLE_INDEX_MASK) | base_idx;
                None
            } else {
                tuple_index = (tuple_index & !TUPLE_INDEX_MASK) | EMBEDDED_PEAK_TUPLE;
                Some(mini_peak)
            }
        };

        let intermediate_slice: Option<&[u8]> = if has_intermediate {
            let inter_len = tuple_bytes.checked_mul(2)?;
            let inter_end = pos.checked_add(inter_len)?;
            let s = mini_data.get(pos..inter_end)?;
            pos = inter_end;
            Some(s)
        } else {
            None
        };

        new_headers.extend_from_slice(&var_data_size.to_be_bytes());
        new_headers.extend_from_slice(&tuple_index.to_be_bytes());
        if let Some(peak) = peak_slice {
            new_headers.extend_from_slice(peak);
        }
        if let Some(inter) = intermediate_slice {
            new_headers.extend_from_slice(inter);
        }
    }

    if pos > orig_data_offset {
        return None;
    }

    let new_data_offset = 4usize.checked_add(new_headers.len())?;
    if new_data_offset > u16::MAX as usize {
        return None;
    }
    let serialized_data = mini_data.get(orig_data_offset..)?;

    let mut out = Vec::with_capacity(new_data_offset + serialized_data.len());
    out.extend_from_slice(&tuple_var_count_raw.to_be_bytes());
    out.extend_from_slice(&(new_data_offset as u16).to_be_bytes());
    out.extend_from_slice(&new_headers);
    out.extend_from_slice(serialized_data);
    Some(out)
}

fn splice_gvar(
    base_gvar_bytes: &[u8],
    mini_gvar_bytes: Option<&[u8]>,
    base_num_glyphs: usize,
    new_num_glyphs: usize,
    dirty_base_to_mini: &HashMap<u16, u16>,
) -> Option<Vec<u8>> {
    let base = parse_gvar(base_gvar_bytes)?;
    if base.glyph_offsets.len() != base_num_glyphs + 1 {
        return None;
    }
    let mini = match mini_gvar_bytes {
        Some(bytes) => {
            let parsed = parse_gvar(bytes)?;
            if base.axis_count != parsed.axis_count {
                return None;
            }
            Some(parsed)
        }
        None => None,
    };

    let tuple_bytes = base.axis_count.checked_mul(2)?;
    let base_shared_map: HashMap<&[u8], u16> = if mini.is_some() {
        // TupleVariationHeader's shared-tuple index is 12 bits (`TUPLE_INDEX_MASK = 0x0FFF`);
        // indices >= 4096 would collide with EMBEDDED_PEAK_TUPLE / INTERMEDIATE_REGION /
        // PRIVATE_POINT_NUMBERS flags, so leave them unmapped to fall back to embedded peaks.
        let addressable_shared_tuples =
            base.shared_tuple_count.min((TUPLE_INDEX_MASK as usize) + 1);
        let mut map = HashMap::with_capacity(addressable_shared_tuples);
        for idx in 0..addressable_shared_tuples {
            let Some(start) = idx.checked_mul(tuple_bytes) else {
                break;
            };
            let Some(end) = start.checked_add(tuple_bytes) else {
                break;
            };
            if let Some(slice) = base.shared_tuples_raw.get(start..end) {
                map.entry(slice).or_insert(idx as u16);
            }
        }
        map
    } else {
        HashMap::new()
    };

    let mut new_data_array = Vec::with_capacity(base.data_array.len() + 1024);
    let mut new_offsets: Vec<u32> = Vec::with_capacity(new_num_glyphs + 1);

    for gid in 0..new_num_glyphs {
        new_offsets.push(u32::try_from(new_data_array.len()).ok()?);
        if let Some(&mini_gid) = dirty_base_to_mini.get(&(gid as u16)) {
            if let Some(ref mini) = mini {
                let m = mini_gid as usize;
                let start = *mini.glyph_offsets.get(m)?;
                let end = *mini.glyph_offsets.get(m + 1)?;
                let raw = mini.data_array.get(start..end)?;
                let rewritten = rewrite_gvar_glyph_data(
                    raw,
                    base.axis_count,
                    mini.shared_tuples_raw,
                    &base_shared_map,
                )?;
                new_data_array.extend_from_slice(&rewritten);
                if new_data_array.len() % 2 != 0 {
                    new_data_array.push(0);
                }
            }
            // When `mini` is `None`, the dirty glyph has zero outline deltas across
            // all stations, so its spliced gvar record is empty (0 bytes).
        } else {
            let start = *base.glyph_offsets.get(gid)?;
            let end = *base.glyph_offsets.get(gid + 1)?;
            let raw = base.data_array.get(start..end)?;
            new_data_array.extend_from_slice(raw);
            if new_data_array.len() % 2 != 0 {
                new_data_array.push(0);
            }
        }
    }
    new_offsets.push(u32::try_from(new_data_array.len()).ok()?);

    // Emit long-offset gvar (flags = 1):
    // header (20) + offsets ((new_num_glyphs + 1) * 4) + sharedTuples + dataArray
    let offsets_bytes_len = (new_num_glyphs + 1).checked_mul(4)?;
    let shared_tuples_offset = 20usize.checked_add(offsets_bytes_len)?;
    let data_array_offset = shared_tuples_offset.checked_add(base.shared_tuples_raw.len())?;
    let axis_count_u16 = u16::try_from(base.axis_count).ok()?;
    let shared_tuple_count_u16 = u16::try_from(base.shared_tuple_count).ok()?;
    let shared_tuples_offset_u32 = u32::try_from(shared_tuples_offset).ok()?;
    let num_glyphs_u16 = u16::try_from(new_num_glyphs).ok()?;
    let data_array_offset_u32 = u32::try_from(data_array_offset).ok()?;

    let mut out = Vec::with_capacity(data_array_offset.checked_add(new_data_array.len())?);
    out.extend_from_slice(&1u16.to_be_bytes()); // majorVersion
    out.extend_from_slice(&0u16.to_be_bytes()); // minorVersion
    out.extend_from_slice(&axis_count_u16.to_be_bytes());
    out.extend_from_slice(&shared_tuple_count_u16.to_be_bytes());
    out.extend_from_slice(&shared_tuples_offset_u32.to_be_bytes());
    out.extend_from_slice(&num_glyphs_u16.to_be_bytes());
    out.extend_from_slice(&1u16.to_be_bytes()); // flags = long offsets
    out.extend_from_slice(&data_array_offset_u32.to_be_bytes());
    for off in new_offsets {
        out.extend_from_slice(&off.to_be_bytes());
    }
    out.extend_from_slice(base.shared_tuples_raw);
    out.extend_from_slice(&new_data_array);
    Some(out)
}

fn merge_maxp(base_maxp: &[u8], mini_maxp: &[u8], new_num_glyphs: u16) -> Option<Vec<u8>> {
    let mut out = base_maxp.to_vec();
    if out.len() < 6 {
        return None;
    }
    out[4..6].copy_from_slice(&new_num_glyphs.to_be_bytes());
    if out.len() >= 32 && mini_maxp.len() >= 32 {
        // Version 1.0 TrueType maxp: update maxPoints (6), maxContours (8),
        // maxCompositePoints (10), maxCompositeContours (12),
        // maxComponentElements (28), maxComponentDepth (30).
        for offset in [6usize, 8, 10, 12, 28, 30] {
            let b = read_u16_be(&out, offset)?;
            let m = read_u16_be(mini_maxp, offset)?;
            if m > b {
                out[offset..offset + 2].copy_from_slice(&m.to_be_bytes());
            }
        }
    }
    Some(out)
}

fn convert_variation_regions(
    region_list: &read_fonts::tables::variations::VariationRegionList<'_>,
) -> Option<Vec<VariationRegion>> {
    let mut out = Vec::with_capacity(region_list.region_count() as usize);
    for region in region_list.variation_regions().iter() {
        let region = region.ok()?;
        let coords = region
            .region_axes()
            .iter()
            .map(|axis| {
                RegionAxisCoordinates::new(axis.start_coord(), axis.peak_coord(), axis.end_coord())
            })
            .collect();
        out.push(VariationRegion::new(coords));
    }
    Some(out)
}

fn extract_hvar_advance_deltas(
    hvar: &read_fonts::tables::hvar::Hvar<'_>,
    ivs: &read_fonts::tables::variations::ItemVariationStore<'_>,
    regions: &[VariationRegion],
    gid: u16,
) -> Option<Vec<(VariationRegion, i32)>> {
    let (idx, explicit_mapping) = match hvar.advance_width_mapping() {
        Some(Ok(map)) => (map.get(gid as u32).ok()?, true),
        Some(Err(_)) => return None,
        None => (
            DeltaSetIndex {
                outer: 0,
                inner: gid,
            },
            false,
        ),
    };
    if idx == DeltaSetIndex::NO_VARIATION_INDEX {
        return Some(Vec::new());
    }
    let data = match ivs.item_variation_data().get(idx.outer as usize) {
        Some(d) => d.ok()?,
        None => return Some(Vec::new()),
    };
    if idx.inner >= data.item_count() {
        return if explicit_mapping {
            None
        } else {
            Some(Vec::new())
        };
    }
    let region_indices = data.region_indexes();
    let mut deltas = Vec::with_capacity(region_indices.len());
    for (region_idx, delta) in region_indices.iter().zip(data.delta_set(idx.inner)) {
        if delta != 0 {
            let region = regions.get(region_idx.get() as usize)?.clone();
            deltas.push((region, delta));
        }
    }
    Some(deltas)
}

fn hvar_deltas_equal(a: &[(VariationRegion, i32)], b: &[(VariationRegion, i32)]) -> bool {
    a.len() == b.len() && a.iter().all(|pair| b.contains(pair))
}

fn splice_hvar(
    base_font: &FontRef<'_>,
    mini_font: Option<&FontRef<'_>>,
    base_num_glyphs: usize,
    new_num_glyphs: usize,
    dirty_base_to_mini: &HashMap<u16, u16>,
) -> Option<Option<Vec<u8>>> {
    let base_hvar = base_font.hvar().ok()?;
    if base_hvar.lsb_mapping().is_some() || base_hvar.rsb_mapping().is_some() {
        return None;
    }

    let base_ivs = base_hvar.item_variation_store().ok()?;
    let base_region_list = base_ivs.variation_region_list().ok()?;
    let axis_count = base_region_list.axis_count();
    let base_regions = convert_variation_regions(&base_region_list)?;

    let mini_hvar_ctx = match mini_font {
        Some(mf) => {
            let mini_hvar = mf.hvar().ok()?;
            if mini_hvar.lsb_mapping().is_some() || mini_hvar.rsb_mapping().is_some() {
                return None;
            }
            let mini_ivs = mini_hvar.item_variation_store().ok()?;
            let mini_region_list = mini_ivs.variation_region_list().ok()?;
            if axis_count != mini_region_list.axis_count() {
                return None;
            }
            let mini_regions = convert_variation_regions(&mini_region_list)?;
            Some((mini_hvar, mini_ivs, mini_regions))
        }
        None => None,
    };

    // Fast path (CW-59): if no GIDs were appended AND every dirty glyph's
    // advance-width variation deltas match `base_font`, skip rebuilding HVAR.
    let mut dirty_deltas: HashMap<u16, Vec<(VariationRegion, i32)>> =
        HashMap::with_capacity(dirty_base_to_mini.len());
    let mut any_delta_changed = new_num_glyphs > base_num_glyphs;
    for (&base_gid, &mini_gid) in dirty_base_to_mini {
        let mini_d = match &mini_hvar_ctx {
            Some((mini_hvar, mini_ivs, mini_regions)) => {
                extract_hvar_advance_deltas(mini_hvar, mini_ivs, mini_regions, mini_gid)?
            }
            None => Vec::new(),
        };
        if (base_gid as usize) < base_num_glyphs {
            let base_d =
                extract_hvar_advance_deltas(&base_hvar, &base_ivs, &base_regions, base_gid)?;
            if !hvar_deltas_equal(&base_d, &mini_d) {
                any_delta_changed = true;
            }
        }
        dirty_deltas.insert(base_gid, mini_d);
    }
    if !any_delta_changed {
        return Some(None);
    }

    let mut builder = VariationStoreBuilder::new(axis_count);
    let mut var_idxes = Vec::with_capacity(new_num_glyphs);
    for gid in 0..new_num_glyphs {
        let gid16 = gid as u16;
        let deltas = if let Some(mini_d) = dirty_deltas.remove(&gid16) {
            mini_d
        } else {
            extract_hvar_advance_deltas(&base_hvar, &base_ivs, &base_regions, gid16)?
        };
        var_idxes.push(builder.add_deltas(deltas));
    }

    let (varstore, varidx_map) = builder.build();
    let varidx_map: DeltaSetIndexMap = var_idxes
        .into_iter()
        .map(|idx| varidx_map.get(idx))
        .collect::<Option<Vec<_>>>()?
        .into_iter()
        .collect();
    let hvar = Hvar::new(varstore, Some(varidx_map), None, None);
    Some(Some(write_fonts::dump_table(&hvar).ok()?))
}

/// Splice the `GPOS` (and `GDEF`, if present) table from a `skip_outlines=true`
/// kerning-only TTF into `base_ttf`, preserving `glyf`, `loca`, `gvar`, `hmtx`,
/// `HVAR`, `GSUB`, `cmap`, `fvar`, `STAT`, `name`, `OS/2`, `post`, `head`, `maxp`
/// verbatim. When `drop_gdef_if_missing` is `true` and `gpos_ttf` omits `GDEF`,
/// any stale `GDEF` table in `base_ttf` is dropped instead of copied verbatim.
/// Returns `None` if glyph order does not match 1-for-1 (caller falls back
/// cleanly to full `fontc`).
pub fn splice_gpos_into_ttf(
    base_ttf: &[u8],
    base_glyph_order: &[SmolStr],
    gpos_ttf: &[u8],
    drop_gdef_if_missing: bool,
) -> Option<Vec<u8>> {
    let base_font = FontRef::new(base_ttf).ok()?;
    let gpos_font = FontRef::new(gpos_ttf).ok()?;
    let gpos_num_glyphs = gpos_font.maxp().ok()?.num_glyphs() as usize;
    if gpos_num_glyphs != base_glyph_order.len() {
        return None;
    }
    let gpos_post = gpos_font.post().ok()?;
    for (gid, expected_name) in base_glyph_order.iter().enumerate() {
        let name = gpos_post.glyph_name(read_fonts::types::GlyphId16::new(gid as u16))?;
        if name != expected_name.as_str() {
            return None;
        }
    }

    let mut builder = FontBuilder::new();
    let gpos_has_gdef = gpos_font.table_data(TAG_GDEF).is_some();

    if let Some(gpos_data) = gpos_font.table_data(TAG_GPOS) {
        builder.add_raw(TAG_GPOS, gpos_data.as_bytes());
    }
    if let Some(gdef_data) = gpos_font.table_data(TAG_GDEF) {
        builder.add_raw(TAG_GDEF, gdef_data.as_bytes());
    }

    for record in base_font.table_directory.table_records() {
        let tag = record.tag();
        if tag == TAG_GPOS || (tag == TAG_GDEF && (gpos_has_gdef || drop_gdef_if_missing)) {
            continue;
        }
        let raw = base_font.table_data(tag)?.as_bytes();
        if tag == TAG_HEAD {
            if raw.len() < 54 {
                return None;
            }
            let mut head = raw.to_vec();
            head[8..12].copy_from_slice(&0u32.to_be_bytes());
            head[20..36].fill(0);
            builder.add_raw(TAG_HEAD, head);
        } else {
            builder.add_raw(tag, raw);
        }
    }

    Some(builder.build())
}

/// Rebuild the `cmap` table (format 4 + format 12, identical to `fontc`) from
/// `(codepoint, gid)` mappings and splice it into `base_ttf`, copying all other
/// tables verbatim.
///
/// Returns `Err` if `base_ttf` cannot be parsed, has a format 14 UVS subtable,
/// any mapping references an out-of-range GID or invalid Unicode scalar value,
/// or `write_fonts` returns an error (caller falls back cleanly to full `fontc`).
pub fn splice_cmap_into_ttf(
    base_ttf: &[u8],
    mappings: &[(u32, u16)],
) -> Result<Vec<u8>, String> {
    use read_fonts::tables::cmap::CmapSubtable;
    use write_fonts::{tables::cmap::Cmap, types::GlyphId16};

    let base_font = FontRef::new(base_ttf).map_err(|e| format!("parse base TTF: {e}"))?;
    let num_glyphs = base_font
        .maxp()
        .map_err(|e| format!("read base maxp: {e}"))?
        .num_glyphs();

    // Preserve format 14 UVS subtables by falling back to full fontc if present.
    if let Ok(base_cmap) = base_font.cmap() {
        for rec in base_cmap.encoding_records() {
            if let Ok(CmapSubtable::Format14(_)) = rec.subtable(base_cmap.offset_data()) {
                return Err("base cmap contains format 14 UVS subtable".to_string());
            }
        }
    }

    let mut char_mappings: Vec<(char, write_fonts::types::GlyphId)> =
        Vec::with_capacity(mappings.len());
    for &(cp, gid) in mappings {
        if gid >= num_glyphs {
            return Err(format!(
                "cmap mapping U+{cp:04X} -> GID {gid} out of range (num_glyphs={num_glyphs})"
            ));
        }
        let ch = char::from_u32(cp)
            .ok_or_else(|| format!("invalid Unicode scalar value U+{cp:04X}"))?;
        char_mappings.push((ch, GlyphId16::new(gid).into()));
    }

    let cmap = Cmap::from_mappings(char_mappings)
        .map_err(|e| format!("Cmap::from_mappings failed: {e:?}"))?;
    let new_cmap =
        write_fonts::dump_table(&cmap).map_err(|e| format!("dump_table(cmap) failed: {e:?}"))?;

    let mut builder = FontBuilder::new();
    builder.add_raw(TAG_CMAP, new_cmap);

    for record in base_font.table_directory.table_records() {
        let tag = record.tag();
        if tag == TAG_CMAP {
            continue;
        }
        let raw = base_font
            .table_data(tag)
            .ok_or_else(|| format!("missing table data for {tag}"))?
            .as_bytes();
        if tag == TAG_HEAD {
            if raw.len() < 54 {
                return Err("base head table shorter than 54 bytes".to_string());
            }
            let mut head = raw.to_vec();
            head[8..12].copy_from_slice(&0u32.to_be_bytes());
            head[20..36].fill(0);
            builder.add_raw(TAG_HEAD, head);
        } else {
            builder.add_raw(tag, raw);
        }
    }

    Ok(builder.build())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn m24_splice_gvar_caps_shared_tuple_index_to_12_bits() {
        // Build a synthetic 1-axis base gvar with 4097 shared tuples where
        // index 4096 holds a distinct peak tuple `[0x40, 0x00]` (1.0 in F2Dot14).
        // Because TupleVariationHeader's shared-tuple index is 12 bits
        // (`TUPLE_INDEX_MASK = 0x0FFF`), splicing a mini glyph referencing that
        // peak must fall back to EMBEDDED_PEAK_TUPLE rather than ORing 4096
        // (`0x1000`) into the flag bits.
        let shared_count = 4097usize;
        let axis_count = 1usize;
        let num_glyphs = 1usize;
        let target_peak = [0x40u8, 0x00u8];

        let build_gvar = |shared_tuples: &[u8], glyph_data: &[u8]| -> Vec<u8> {
            let shared_cnt = shared_tuples.len() / (axis_count * 2);
            let offsets_len = (num_glyphs + 1) * 4;
            let shared_off = 20 + offsets_len;
            let data_off = shared_off + shared_tuples.len();
            let mut out = Vec::new();
            out.extend_from_slice(&1u16.to_be_bytes());
            out.extend_from_slice(&0u16.to_be_bytes());
            out.extend_from_slice(&(axis_count as u16).to_be_bytes());
            out.extend_from_slice(&(shared_cnt as u16).to_be_bytes());
            out.extend_from_slice(&(shared_off as u32).to_be_bytes());
            out.extend_from_slice(&(num_glyphs as u16).to_be_bytes());
            out.extend_from_slice(&1u16.to_be_bytes()); // long offsets
            out.extend_from_slice(&(data_off as u32).to_be_bytes());
            out.extend_from_slice(&0u32.to_be_bytes());
            out.extend_from_slice(&(glyph_data.len() as u32).to_be_bytes());
            out.extend_from_slice(shared_tuples);
            out.extend_from_slice(glyph_data);
            out
        };

        let mut base_shared = vec![0u8; shared_count * 2];
        base_shared[4096 * 2..4096 * 2 + 2].copy_from_slice(&target_peak);
        let base_gvar = build_gvar(&base_shared, &[]);

        // Mini gvar has 1 shared tuple at index 0 matching base's index 4096,
        // and 1 TupleVariationHeader referencing shared index 0 (flags = 0x0000).
        let mini_shared = target_peak;
        let mut mini_glyph_data = Vec::new();
        mini_glyph_data.extend_from_slice(&1u16.to_be_bytes()); // tupleVariationCount = 1
        mini_glyph_data.extend_from_slice(&8u16.to_be_bytes()); // dataOffset = 4 + 4
        mini_glyph_data.extend_from_slice(&2u16.to_be_bytes()); // variationDataSize = 2
        mini_glyph_data.extend_from_slice(&0u16.to_be_bytes()); // tupleIndex = shared #0
        mini_glyph_data.extend_from_slice(&[0x00, 0x01]); // payload
        let mini_gvar = build_gvar(&mini_shared, &mini_glyph_data);

        let mut dirty = HashMap::new();
        dirty.insert(0u16, 0u16);
        let spliced = splice_gvar(&base_gvar, Some(&mini_gvar), num_glyphs, num_glyphs, &dirty)
            .expect("splice_gvar should succeed");
        let parsed = parse_gvar(&spliced).expect("spliced gvar should parse");
        let rec = &parsed.data_array[parsed.glyph_offsets[0]..parsed.glyph_offsets[1]];
        let rewritten_tuple_index = read_u16_be(rec, 6).expect("tupleIndex");
        assert_ne!(
            rewritten_tuple_index & EMBEDDED_PEAK_TUPLE,
            0,
            "shared tuple >= 4096 must fall back to EMBEDDED_PEAK_TUPLE"
        );
        assert_eq!(
            rewritten_tuple_index & INTERMEDIATE_REGION,
            0,
            "INTERMEDIATE_REGION flag must not be clobbered"
        );
        assert_eq!(
            &rec[8..10],
            &target_peak,
            "embedded peak bytes must match target_peak"
        );
    }

    #[test]
    fn m29_extract_hvar_advance_deltas_guards_item_count_bounds() {
        use read_fonts::FontRead;
        use write_fonts::types::F2Dot14;

        let region = VariationRegion::new(vec![RegionAxisCoordinates::new(
            F2Dot14::from_f32(0.0),
            F2Dot14::from_f32(1.0),
            F2Dot14::from_f32(1.0),
        )]);
        let mut builder = VariationStoreBuilder::new(1);
        let _idx0 = builder.add_deltas(vec![(region.clone(), 40)]);
        let (varstore, _) = builder.build();

        // Direct-GID HVAR (no advance_width_mapping) with 1 item (gid 0).
        let direct_hvar_bytes =
            write_fonts::dump_table(&Hvar::new(varstore.clone(), None, None, None))
                .expect("dump direct HVAR");
        let direct_hvar =
            read_fonts::tables::hvar::Hvar::read(read_fonts::FontData::new(&direct_hvar_bytes))
                .expect("read direct HVAR");
        let direct_ivs = direct_hvar.item_variation_store().expect("ivs");
        let direct_regions =
            convert_variation_regions(&direct_ivs.variation_region_list().expect("region list"))
                .expect("regions");
        assert_eq!(
            extract_hvar_advance_deltas(&direct_hvar, &direct_ivs, &direct_regions, 0),
            Some(vec![(region, 40)])
        );
        assert_eq!(
            extract_hvar_advance_deltas(&direct_hvar, &direct_ivs, &direct_regions, 5),
            Some(Vec::new()),
            "unmapped trailing GID in direct HVAR must return empty deltas"
        );

        // Explicit mapping pointing past item_count (outer=0, inner=99) must return None (fallback).
        let bad_map: DeltaSetIndexMap = [99u32].into_iter().collect();
        let bad_hvar_bytes =
            write_fonts::dump_table(&Hvar::new(varstore, Some(bad_map), None, None))
                .expect("dump explicit HVAR");
        let bad_hvar =
            read_fonts::tables::hvar::Hvar::read(read_fonts::FontData::new(&bad_hvar_bytes))
                .expect("read explicit HVAR");
        let bad_ivs = bad_hvar.item_variation_store().expect("ivs");
        let bad_regions =
            convert_variation_regions(&bad_ivs.variation_region_list().expect("region list"))
                .expect("regions");
        assert_eq!(
            extract_hvar_advance_deltas(&bad_hvar, &bad_ivs, &bad_regions, 0),
            None,
            "out-of-bounds explicit HVAR mapping must return None to trigger fallback"
        );
    }

    #[test]
    fn m33_rewrite_gvar_glyph_data_rejects_header_overrun_past_data_offset() {
        // tupleVariationCount = 1, orig_data_offset = 6 (too small for a 4-byte
        // header + 4-byte TupleVariationHeader = 8 bytes). Must return None.
        let mut malformed = Vec::new();
        malformed.extend_from_slice(&1u16.to_be_bytes()); // tupleVariationCount = 1
        malformed.extend_from_slice(&6u16.to_be_bytes()); // orig_data_offset = 6 (< 8)
        malformed.extend_from_slice(&2u16.to_be_bytes()); // variationDataSize = 2
        malformed.extend_from_slice(&0u16.to_be_bytes()); // tupleIndex = shared #0
        malformed.extend_from_slice(&[0x00, 0x01]);
        let shared = [0x40u8, 0x00u8];
        let base_shared_map = HashMap::new();
        assert_eq!(
            rewrite_gvar_glyph_data(&malformed, 1, &shared, &base_shared_map),
            None,
            "malformed gvar header extending past orig_data_offset must return None"
        );
    }

    #[test]
    fn m35_fast_ttf_patch_guards_overflowing_offsets() {
        assert_eq!(read_u16_be(&[0, 1], usize::MAX), None);
        assert_eq!(read_i16_be(&[0, 1], usize::MAX - 1), None);
        assert_eq!(read_u32_be(&[0, 1, 2, 3], usize::MAX - 2), None);

        // Overflowing axis_count * 2 in rewrite_gvar_glyph_data must return None.
        let mut mini = Vec::new();
        mini.extend_from_slice(&1u16.to_be_bytes());
        mini.extend_from_slice(&8u16.to_be_bytes());
        mini.extend_from_slice(&0u16.to_be_bytes());
        mini.extend_from_slice(&EMBEDDED_PEAK_TUPLE.to_be_bytes());
        assert_eq!(
            rewrite_gvar_glyph_data(&mini, usize::MAX, &[], &HashMap::new()),
            None
        );
    }

    #[test]
    fn m40_splice_hmtx_and_hhea_updates_advance_width_max_when_widest_glyph_narrowed() {
        // Build minimal base_font (2 glyphs: adv 600, 900 -> hhea.advanceWidthMax = 900)
        // and mini_font (2 glyphs: adv 600, 400 -> hhea.advanceWidthMax = 600).
        // Splicing gid 1 from mini into base must lower hhea.advanceWidthMax to 600.
        let make_font = |adv0: u16, adv1: u16, hhea_max: u16| -> Vec<u8> {
            let mut hmtx = Vec::new();
            hmtx.extend_from_slice(&adv0.to_be_bytes());
            hmtx.extend_from_slice(&0i16.to_be_bytes());
            hmtx.extend_from_slice(&adv1.to_be_bytes());
            hmtx.extend_from_slice(&0i16.to_be_bytes());

            let mut hhea = vec![0u8; 36];
            hhea[0..4].copy_from_slice(&0x0001_0000u32.to_be_bytes()); // version 1.0
            hhea[10..12].copy_from_slice(&hhea_max.to_be_bytes()); // advanceWidthMax
            hhea[34..36].copy_from_slice(&2u16.to_be_bytes()); // numberOfHMetrics

            let mut builder = FontBuilder::new();
            builder.add_raw(TAG_HMTX, hmtx);
            builder.add_raw(TAG_HHEA, hhea);
            builder.build()
        };

        let base_bytes = make_font(600, 900, 900);
        let mini_bytes = make_font(600, 400, 600);
        let base_font = FontRef::new(&base_bytes).unwrap();
        let mini_font = FontRef::new(&mini_bytes).unwrap();
        let base_hmtx = base_font.table_data(TAG_HMTX).unwrap().as_bytes();
        let mini_hmtx = mini_font.table_data(TAG_HMTX).unwrap().as_bytes();
        let mut dirty = HashMap::new();
        dirty.insert(1u16, 1u16);

        let (_new_hmtx, new_hhea) = splice_hmtx_and_hhea(
            &base_font, &mini_font, base_hmtx, 2, mini_hmtx, 2, 2, &dirty,
        )
        .expect("splice_hmtx_and_hhea");

        assert_eq!(
            read_u16_be(&new_hhea, 10),
            Some(600),
            "hhea.advanceWidthMax must decrease to exact max_adv when widest glyph is narrowed"
        );
    }

    #[test]
    fn cw9_splice_cmap_into_ttf_handles_bmp_supplementary_and_errors() {
        // Minimal font with maxp (3 glyphs) + head (54 bytes) + initial cmap.
        let mut maxp = vec![0u8; 6];
        maxp[0..4].copy_from_slice(&0x0000_5000u32.to_be_bytes()); // version 0.5
        maxp[4..6].copy_from_slice(&3u16.to_be_bytes()); // numGlyphs = 3
        let head = vec![0u8; 54];
        let init_cmap = write_fonts::tables::cmap::Cmap::from_mappings([(
            'a',
            write_fonts::types::GlyphId16::new(1).into(),
        )])
        .unwrap();
        let mut builder = FontBuilder::new();
        builder.add_raw(TAG_MAXP, maxp);
        builder.add_raw(TAG_HEAD, head);
        builder.add_raw(TAG_CMAP, write_fonts::dump_table(&init_cmap).unwrap());
        let base_ttf = builder.build();

        // 1. Splice BMP + supplementary codepoints -> format 4 + format 12.
        let patched = splice_cmap_into_ttf(&base_ttf, &[(0x0061, 1), (0x00E9, 2), (0x1F600, 2)])
            .expect("splice_cmap_into_ttf should succeed");
        let font = FontRef::new(&patched).unwrap();
        let cmap = font.cmap().unwrap();
        assert_eq!(cmap.map_codepoint(0x0061u32), Some(read_fonts::types::GlyphId::new(1)));
        assert_eq!(cmap.map_codepoint(0x00E9u32), Some(read_fonts::types::GlyphId::new(2)));
        assert_eq!(cmap.map_codepoint(0x1F600u32), Some(read_fonts::types::GlyphId::new(2)));
        assert_eq!(cmap.map_codepoint(0x0062u32), None);

        // 2. Out-of-range GID must return Err.
        assert!(
            splice_cmap_into_ttf(&base_ttf, &[(0x0061, 3)]).is_err(),
            "GID >= num_glyphs must fail cleanly"
        );

        // 3. Invalid Unicode scalar value (surrogate) must return Err.
        assert!(
            splice_cmap_into_ttf(&base_ttf, &[(0xD800, 1)]).is_err(),
            "surrogate codepoint must fail cleanly"
        );
    }

    #[test]
    fn c57_splice_gpos_drops_stale_gdef_when_requested() {
        let mut maxp = vec![0u8; 6];
        maxp[0..4].copy_from_slice(&0x0000_5000u32.to_be_bytes()); // version 0.5
        maxp[4..6].copy_from_slice(&2u16.to_be_bytes()); // numGlyphs = 2
        let head = vec![0u8; 54];
        let post = write_fonts::tables::post::Post::new_v2([".notdef", "a"]);
        let post_bytes = write_fonts::dump_table(&post).unwrap();
        let fake_gpos = vec![0u8; 12];
        let fake_gdef = vec![0xDE, 0xAD, 0xBE, 0xEF, 0, 1, 0, 0, 0, 0, 0, 0];

        let mut base_builder = FontBuilder::new();
        base_builder.add_raw(TAG_MAXP, maxp.clone());
        base_builder.add_raw(TAG_HEAD, head.clone());
        base_builder.add_raw(TAG_POST, post_bytes.clone());
        base_builder.add_raw(TAG_GPOS, fake_gpos.clone());
        base_builder.add_raw(TAG_GDEF, fake_gdef.clone());
        let base_ttf = base_builder.build();

        // gpos_ttf has GPOS but NO GDEF (e.g. last mark category / anchor removed).
        let mut gpos_builder = FontBuilder::new();
        gpos_builder.add_raw(TAG_MAXP, maxp);
        gpos_builder.add_raw(TAG_HEAD, head);
        gpos_builder.add_raw(TAG_POST, post_bytes);
        gpos_builder.add_raw(TAG_GPOS, vec![1u8; 12]);
        let gpos_ttf = gpos_builder.build();

        let order = vec![SmolStr::new(".notdef"), SmolStr::new("a")];

        // 1. drop_gdef_if_missing = true must drop the stale GDEF and produce a valid SFNT.
        let dropped = splice_gpos_into_ttf(&base_ttf, &order, &gpos_ttf, true)
            .expect("splice_gpos_into_ttf(drop_gdef_if_missing=true) should succeed");
        let dropped_font = FontRef::new(&dropped).expect("valid SFNT after dropping GDEF");
        assert!(
            dropped_font.table_data(TAG_GDEF).is_none(),
            "stale GDEF must be omitted when drop_gdef_if_missing is true and gpos_ttf has no GDEF"
        );
        assert_eq!(
            dropped_font.table_data(TAG_GPOS).unwrap().as_bytes(),
            &[1u8; 12],
            "new GPOS must be spliced in"
        );
        assert_eq!(
            dropped_font.table_directory.num_tables(),
            4,
            "table directory must contain exact 4 remaining tables (head, maxp, post, GPOS)"
        );

        // 2. drop_gdef_if_missing = false keeps base_ttf's GDEF verbatim.
        let kept = splice_gpos_into_ttf(&base_ttf, &order, &gpos_ttf, false)
            .expect("splice_gpos_into_ttf(drop_gdef_if_missing=false) should succeed");
        let kept_font = FontRef::new(&kept).expect("valid SFNT when keeping GDEF");
        assert_eq!(
            kept_font.table_data(TAG_GDEF).unwrap().as_bytes(),
            fake_gdef.as_slice(),
            "GDEF should be retained when drop_gdef_if_missing is false"
        );
        assert_eq!(kept_font.table_directory.num_tables(), 5);
    }
}
