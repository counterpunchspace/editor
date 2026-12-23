use read_fonts::tables::glyf::Glyph;
use read_fonts::types::{GlyphId, NameId};
use read_fonts::{FontRef, TableProvider};
use serde::Serialize;
use serde_json::{json, Value};
use std::fmt;

pub const MAX_QUERY_COUNT: usize = 64;
pub const MAX_REQUEST_BYTES: usize = 256 * 1024;
pub const MAX_OUTPUT_BYTES: usize = 64 * 1024;
pub const MAX_LIST_SIZE: usize = 256;
pub const MAX_RAW_BYTES: usize = 4096;
pub const MAX_RECURSION_DEPTH: usize = 8;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum FontPath {
    UnitsPerEm,
    NumGlyphs,
    Name {
        platform_id: u16,
        encoding_id: u16,
        language_id: u16,
        name_id: u16,
    },
    VariationAxis {
        index: usize,
        field: Option<VariationAxisField>,
    },
    HorizontalMetric {
        glyph_id: u16,
        field: HorizontalMetricField,
    },
    CmapGlyph {
        codepoint: u32,
    },
    GlyphOutline {
        glyph_id: u16,
    },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum VariationAxisField {
    Tag,
    MinValue,
    DefaultValue,
    MaxValue,
    Flags,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum HorizontalMetricField {
    AdvanceWidth,
    SideBearing,
}

#[derive(Debug, PartialEq, Serialize)]
pub struct InspectionResult {
    pub values: Vec<Value>,
}

#[derive(Debug, PartialEq, Serialize)]
pub struct FontChildEntry {
    pub path: String,
    pub label: String,
    pub kind: String,
    pub value: Value,
}

#[derive(Debug, PartialEq, Serialize)]
pub struct FontChildrenResult {
    pub path: String,
    pub children: Vec<FontChildEntry>,
    pub truncated: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum InspectionError {
    QueryLimitExceeded,
    OutputLimitExceeded,
    ListLimitExceeded,
    RawDataLimitExceeded,
    RecursionLimitExceeded,
    InvalidPath(String),
    InvalidValue(String),
    Font(String),
}

impl fmt::Display for InspectionError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::QueryLimitExceeded => formatter.write_str("inspection query limit exceeded"),
            Self::OutputLimitExceeded => formatter.write_str("inspection output limit exceeded"),
            Self::ListLimitExceeded => formatter.write_str("inspection list limit exceeded"),
            Self::RawDataLimitExceeded => formatter.write_str("inspection raw data limit exceeded"),
            Self::RecursionLimitExceeded => {
                formatter.write_str("inspection recursion limit exceeded")
            }
            Self::InvalidPath(path) => write!(formatter, "invalid font path: {path}"),
            Self::InvalidValue(value) => write!(formatter, "invalid font path value: {value}"),
            Self::Font(error) => write!(formatter, "font inspection failed: {error}"),
        }
    }
}

impl std::error::Error for InspectionError {}

pub fn parse_path(path: &str) -> Result<FontPath, InspectionError> {
    let parts: Vec<&str> = path.split('/').skip(1).collect();
    if path.is_empty() || !path.starts_with('/') {
        return Err(InspectionError::InvalidPath(path.to_owned()));
    }
    if parts.len() > MAX_RECURSION_DEPTH {
        return Err(InspectionError::RecursionLimitExceeded);
    }

    match parts.as_slice() {
        ["tables", "head", "unitsPerEm"] => Ok(FontPath::UnitsPerEm),
        ["tables", "maxp", "numGlyphs"] => Ok(FontPath::NumGlyphs),
        ["tables", "name", "records", platform, encoding, language, name, "string"] => {
            Ok(FontPath::Name {
                platform_id: parse_u16_segment(platform, "platformID")?,
                encoding_id: parse_u16_segment(encoding, "encodingID")?,
                language_id: parse_u16_segment(language, "languageID")?,
                name_id: parse_u16_segment(name, "nameID")?,
            })
        }
        ["tables", "fvar", "axes", index] => Ok(FontPath::VariationAxis {
            index: parse_list_index(index, "index")?,
            field: None,
        }),
        ["tables", "fvar", "axes", index, field] => Ok(FontPath::VariationAxis {
            index: parse_list_index(index, "index")?,
            field: Some(parse_variation_axis_field(field)?),
        }),
        ["tables", "hmtx", "metrics", gid, "advanceWidth"] => Ok(FontPath::HorizontalMetric {
            glyph_id: parse_u16_segment(gid, "gid")?,
            field: HorizontalMetricField::AdvanceWidth,
        }),
        ["tables", "hmtx", "metrics", gid, "sideBearing"] => Ok(FontPath::HorizontalMetric {
            glyph_id: parse_u16_segment(gid, "gid")?,
            field: HorizontalMetricField::SideBearing,
        }),
        ["tables", "cmap", codepoint, "gid"] => Ok(FontPath::CmapGlyph {
            codepoint: parse_codepoint(codepoint)?,
        }),
        ["tables", "glyf", gid, "outline"] => Ok(FontPath::GlyphOutline {
            glyph_id: parse_u16_segment(gid, "gid")?,
        }),
        _ => Err(InspectionError::InvalidPath(path.to_owned())),
    }
}

fn inspect_font_bytes_with_json(
    bytes: &[u8],
    font_index: u32,
    paths: &[FontPath],
) -> Result<(InspectionResult, String), InspectionError> {
    if paths.len() > MAX_QUERY_COUNT {
        return Err(InspectionError::QueryLimitExceeded);
    }

    let font = FontRef::from_index(bytes, font_index)
        .map_err(|error| InspectionError::Font(format!("{error:?}")))?;
    let mut values = Vec::with_capacity(paths.len());

    for path in paths {
        values.push(resolve_path(&font, path)?);
    }

    let result = InspectionResult { values };
    let encoded =
        serde_json::to_string(&result).map_err(|error| InspectionError::Font(error.to_string()))?;
    if encoded.len() > MAX_OUTPUT_BYTES {
        return Err(InspectionError::OutputLimitExceeded);
    }
    Ok((result, encoded))
}

#[cfg(test)]
pub fn inspect_font_bytes(
    bytes: &[u8],
    font_index: u32,
    paths: &[FontPath],
) -> Result<InspectionResult, InspectionError> {
    inspect_font_bytes_with_json(bytes, font_index, paths).map(|(result, _)| result)
}

pub fn inspect_font_bytes_json(
    bytes: &[u8],
    font_index: u32,
    paths: &[FontPath],
) -> Result<String, InspectionError> {
    inspect_font_bytes_with_json(bytes, font_index, paths).map(|(_, json)| json)
}

pub fn list_font_children_json(
    bytes: &[u8],
    font_index: u32,
    path: &str,
    limit: usize,
) -> Result<String, InspectionError> {
    let result = list_font_children(bytes, font_index, path, limit)?;
    let encoded =
        serde_json::to_string(&result).map_err(|error| InspectionError::Font(error.to_string()))?;
    if encoded.len() > MAX_OUTPUT_BYTES {
        return Err(InspectionError::OutputLimitExceeded);
    }
    Ok(encoded)
}

pub fn list_font_children(
    bytes: &[u8],
    font_index: u32,
    path: &str,
    limit: usize,
) -> Result<FontChildrenResult, InspectionError> {
    if path.is_empty() || !path.starts_with('/') {
        return Err(InspectionError::InvalidPath(path.to_owned()));
    }

    let font = FontRef::from_index(bytes, font_index)
        .map_err(|error| InspectionError::Font(format!("{error:?}")))?;
    let limit = limit.min(MAX_LIST_SIZE);

    match path {
        "/" => Ok(children_result(
            path,
            vec![make_collection_child("/tables", "tables", "collection")],
        )),
        "/tables" => Ok(children_result(
            path,
            vec![
                make_collection_child("/tables/head", "head", "table"),
                make_collection_child("/tables/maxp", "maxp", "table"),
                make_collection_child("/tables/name", "name", "table"),
                make_collection_child("/tables/fvar", "fvar", "table"),
                make_collection_child("/tables/hmtx", "hmtx", "table"),
                make_collection_child("/tables/cmap", "cmap", "table"),
                make_collection_child("/tables/glyf", "glyf", "table"),
            ],
        )),
        "/tables/name" => Ok(children_result(
            path,
            vec![make_collection_child(
                "/tables/name/records",
                "records",
                "collection",
            )],
        )),
        "/tables/name/records" => list_name_records(&font, limit),
        "/tables/fvar" => Ok(children_result(
            path,
            vec![make_collection_child(
                "/tables/fvar/axes",
                "axes",
                "collection",
            )],
        )),
        "/tables/fvar/axes" => list_variation_axes(&font, limit),
        "/tables/hmtx" => Ok(children_result(
            path,
            vec![make_collection_child(
                "/tables/hmtx/metrics",
                "metrics",
                "collection",
            )],
        )),
        "/tables/hmtx/metrics" => list_horizontal_metrics(&font, limit),
        "/tables/glyf" => list_glyph_children(&font, limit),
        "/tables/cmap" => Ok(empty_children_note(
            path,
            "cmap codepoints are inspect-only; enumerate exact codepoint paths directly.",
        )),
        _ => {
            if let Ok(FontPath::Name {
                platform_id,
                encoding_id,
                language_id,
                name_id,
            }) = parse_path(&format!("{path}/string"))
            {
                let value = resolve_name(&font, platform_id, encoding_id, language_id, name_id)?;
                return Ok(children_result(
                    path,
                    vec![leaf_entry(
                        format!("{path}/string"),
                        format!("nameID={name_id}"),
                        value,
                    )],
                ));
            }

            if let Ok(FontPath::VariationAxis { index, field: None }) = parse_path(path) {
                return Ok(children_result(
                    path,
                    variation_axis_children(&font, index)?,
                ));
            }

            if let Ok(FontPath::HorizontalMetric { glyph_id, field: _ }) =
                parse_path(&format!("{path}/advanceWidth"))
            {
                return Ok(children_result(
                    path,
                    horizontal_metric_children(&font, glyph_id)?,
                ));
            }

            if let Ok(FontPath::GlyphOutline { glyph_id }) = parse_path(&format!("{path}/outline"))
            {
                return Ok(children_result(
                    path,
                    glyph_outline_children(&font, glyph_id)?,
                ));
            }

            Err(InspectionError::InvalidPath(path.to_owned()))
        }
    }
}

fn children_result(path: &str, children: Vec<FontChildEntry>) -> FontChildrenResult {
    FontChildrenResult {
        path: path.to_owned(),
        children,
        truncated: false,
        note: None,
    }
}

fn empty_children_note(path: &str, note: &str) -> FontChildrenResult {
    FontChildrenResult {
        path: path.to_owned(),
        children: Vec::new(),
        truncated: false,
        note: Some(note.to_owned()),
    }
}

fn paginated_children_result(
    path: &str,
    mut children: Vec<FontChildEntry>,
    limit: usize,
) -> FontChildrenResult {
    let truncated = children.len() > limit;
    if truncated {
        children.truncate(limit);
    }
    FontChildrenResult {
        path: path.to_owned(),
        children,
        truncated,
        note: None,
    }
}

fn leaf_entry(path: String, label: impl Into<String>, value: Value) -> FontChildEntry {
    FontChildEntry {
        path,
        label: label.into(),
        kind: "leaf".to_owned(),
        value,
    }
}

fn make_collection_child(path: &str, label: &str, kind: &str) -> FontChildEntry {
    FontChildEntry {
        path: path.to_owned(),
        label: label.to_owned(),
        kind: kind.to_owned(),
        value: Value::Null,
    }
}

fn list_name_records(
    font: &FontRef<'_>,
    limit: usize,
) -> Result<FontChildrenResult, InspectionError> {
    let name = match font.name() {
        Ok(name) => name,
        Err(_) => {
            return Ok(empty_children_note(
                "/tables/name/records",
                "name table is missing",
            ))
        }
    };
    let data = name.string_data();
    let mut children = Vec::new();
    for record in name.name_record().iter().take(limit + 1) {
        if record.length() as usize > MAX_RAW_BYTES {
            return Err(InspectionError::RawDataLimitExceeded);
        }
        let string = record.string(data).map_err(font_error)?.to_string();
        if string.len() > MAX_RAW_BYTES {
            return Err(InspectionError::RawDataLimitExceeded);
        }
        let name_id: u16 = record.name_id().to_u16();
        let path = format!(
            "/tables/name/records/platformID={}/encodingID={}/languageID=0x{:04X}/nameID={}/string",
            record.platform_id(),
            record.encoding_id(),
            record.language_id(),
            name_id
        );
        children.push(FontChildEntry {
            path,
            label: format!("nameID={name_id}: {string}"),
            kind: "nameRecord".to_owned(),
            value: json!({
                "platformID": record.platform_id(),
                "encodingID": record.encoding_id(),
                "languageID": record.language_id(),
                "nameID": name_id,
                "string": string,
            }),
        });
    }

    Ok(paginated_children_result(
        "/tables/name/records",
        children,
        limit,
    ))
}

fn variation_axis_to_json(axis: &read_fonts::tables::fvar::VariationAxisRecord) -> Value {
    json!({
        "tag": axis.axis_tag().to_string(),
        "minValue": axis.min_value().to_f32(),
        "defaultValue": axis.default_value().to_f32(),
        "maxValue": axis.max_value().to_f32(),
        "flags": axis.flags(),
    })
}

fn list_variation_axes(
    font: &FontRef<'_>,
    limit: usize,
) -> Result<FontChildrenResult, InspectionError> {
    let fvar = match font.fvar() {
        Ok(fvar) => fvar,
        Err(_) => {
            return Ok(empty_children_note(
                "/tables/fvar/axes",
                "fvar table is missing",
            ))
        }
    };
    let axes = fvar.axes().map_err(font_error)?;
    let mut children = Vec::new();
    for (index, axis) in axes.iter().take(limit + 1).enumerate() {
        children.push(FontChildEntry {
            path: format!("/tables/fvar/axes/index={index}"),
            label: format!("index={index} tag={}", axis.axis_tag()),
            kind: "variationAxis".to_owned(),
            value: variation_axis_to_json(axis),
        });
    }

    Ok(paginated_children_result(
        "/tables/fvar/axes",
        children,
        limit,
    ))
}

fn variation_axis_children(
    font: &FontRef<'_>,
    index: usize,
) -> Result<Vec<FontChildEntry>, InspectionError> {
    let fvar = match font.fvar() {
        Ok(fvar) => fvar,
        Err(_) => return Ok(Vec::new()),
    };
    let axes = fvar.axes().map_err(font_error)?;
    let Some(axis) = axes.get(index) else {
        return Ok(Vec::new());
    };

    Ok(vec![
        leaf_entry(
            format!("/tables/fvar/axes/index={index}/tag"),
            "tag",
            json!(axis.axis_tag().to_string()),
        ),
        leaf_entry(
            format!("/tables/fvar/axes/index={index}/minValue"),
            "minValue",
            json!(axis.min_value().to_f32()),
        ),
        leaf_entry(
            format!("/tables/fvar/axes/index={index}/defaultValue"),
            "defaultValue",
            json!(axis.default_value().to_f32()),
        ),
        leaf_entry(
            format!("/tables/fvar/axes/index={index}/maxValue"),
            "maxValue",
            json!(axis.max_value().to_f32()),
        ),
        leaf_entry(
            format!("/tables/fvar/axes/index={index}/flags"),
            "flags",
            json!(axis.flags()),
        ),
    ])
}

fn paginate_glyph_children(
    font: &FontRef<'_>,
    limit: usize,
    path: &str,
    mut build_entry: impl FnMut(u16) -> Result<FontChildEntry, InspectionError>,
) -> Result<FontChildrenResult, InspectionError> {
    let max_glyphs = font.maxp().map_err(font_error)?.num_glyphs() as usize;
    let count = max_glyphs.min(limit + 1);
    let mut children = Vec::with_capacity(count);
    for gid in 0..count {
        children.push(build_entry(gid as u16)?);
    }
    Ok(paginated_children_result(path, children, limit))
}

fn list_horizontal_metrics(
    font: &FontRef<'_>,
    limit: usize,
) -> Result<FontChildrenResult, InspectionError> {
    paginate_glyph_children(font, limit, "/tables/hmtx/metrics", |gid| {
        let value = resolve_horizontal_metric(font, gid, HorizontalMetricField::AdvanceWidth)?;
        let side_bearing =
            resolve_horizontal_metric(font, gid, HorizontalMetricField::SideBearing)?;
        Ok(FontChildEntry {
            path: format!("/tables/hmtx/metrics/gid={gid}"),
            label: format!("gid={gid}"),
            kind: "horizontalMetric".to_owned(),
            value: json!({
                "advanceWidth": value,
                "sideBearing": side_bearing,
            }),
        })
    })
}

fn horizontal_metric_children(
    font: &FontRef<'_>,
    glyph_id: u16,
) -> Result<Vec<FontChildEntry>, InspectionError> {
    Ok(vec![
        leaf_entry(
            format!("/tables/hmtx/metrics/gid={glyph_id}/advanceWidth"),
            "advanceWidth",
            resolve_horizontal_metric(font, glyph_id, HorizontalMetricField::AdvanceWidth)?,
        ),
        leaf_entry(
            format!("/tables/hmtx/metrics/gid={glyph_id}/sideBearing"),
            "sideBearing",
            resolve_horizontal_metric(font, glyph_id, HorizontalMetricField::SideBearing)?,
        ),
    ])
}

fn glyph_outline_children(
    font: &FontRef<'_>,
    glyph_id: u16,
) -> Result<Vec<FontChildEntry>, InspectionError> {
    Ok(vec![leaf_entry(
        format!("/tables/glyf/gid={glyph_id}/outline"),
        "outline",
        resolve_glyph_outline(font, glyph_id)?,
    )])
}

fn list_glyph_children(
    font: &FontRef<'_>,
    limit: usize,
) -> Result<FontChildrenResult, InspectionError> {
    paginate_glyph_children(font, limit, "/tables/glyf", |gid| {
        Ok(FontChildEntry {
            path: format!("/tables/glyf/gid={gid}"),
            label: format!("gid={gid}"),
            kind: "glyph".to_owned(),
            value: json!({
                "outlinePath": format!("/tables/glyf/gid={gid}/outline")
            }),
        })
    })
}

fn resolve_path(font: &FontRef<'_>, path: &FontPath) -> Result<Value, InspectionError> {
    match path {
        FontPath::UnitsPerEm => Ok(json!(font.head().map_err(font_error)?.units_per_em())),
        FontPath::NumGlyphs => Ok(json!(font.maxp().map_err(font_error)?.num_glyphs())),
        FontPath::Name {
            platform_id,
            encoding_id,
            language_id,
            name_id,
        } => resolve_name(font, *platform_id, *encoding_id, *language_id, *name_id),
        FontPath::VariationAxis { index, field } => resolve_variation_axis(font, *index, *field),
        FontPath::HorizontalMetric { glyph_id, field } => {
            resolve_horizontal_metric(font, *glyph_id, *field)
        }
        FontPath::CmapGlyph { codepoint } => resolve_cmap(font, *codepoint),
        FontPath::GlyphOutline { glyph_id } => resolve_glyph_outline(font, *glyph_id),
    }
}

fn resolve_name(
    font: &FontRef<'_>,
    platform_id: u16,
    encoding_id: u16,
    language_id: u16,
    name_id: u16,
) -> Result<Value, InspectionError> {
    let name = match font.name() {
        Ok(name) => name,
        Err(_) => return Ok(Value::Null),
    };
    let data = name.string_data();
    let record = name.name_record().iter().find(|record| {
        record.platform_id() == platform_id
            && record.encoding_id() == encoding_id
            && record.language_id() == language_id
            && record.name_id() == NameId::new(name_id)
    });

    let Some(record) = record else {
        return Ok(Value::Null);
    };
    if record.length() as usize > MAX_RAW_BYTES {
        return Err(InspectionError::RawDataLimitExceeded);
    }
    let string = record.string(data).map_err(font_error)?.to_string();
    if string.len() > MAX_RAW_BYTES {
        return Err(InspectionError::RawDataLimitExceeded);
    }
    Ok(json!(string))
}

fn resolve_variation_axis(
    font: &FontRef<'_>,
    index: usize,
    field: Option<VariationAxisField>,
) -> Result<Value, InspectionError> {
    let fvar = match font.fvar() {
        Ok(fvar) => fvar,
        Err(_) => return Ok(Value::Null),
    };
    let axes = fvar.axes().map_err(font_error)?;
    let Some(axis) = axes.get(index) else {
        return Ok(Value::Null);
    };

    let value = match field {
        None => variation_axis_to_json(axis),
        Some(VariationAxisField::Tag) => json!(axis.axis_tag().to_string()),
        Some(VariationAxisField::MinValue) => json!(axis.min_value().to_f32()),
        Some(VariationAxisField::DefaultValue) => json!(axis.default_value().to_f32()),
        Some(VariationAxisField::MaxValue) => json!(axis.max_value().to_f32()),
        Some(VariationAxisField::Flags) => json!(axis.flags()),
    };
    Ok(value)
}

fn resolve_horizontal_metric(
    font: &FontRef<'_>,
    glyph_id: u16,
    field: HorizontalMetricField,
) -> Result<Value, InspectionError> {
    let max_glyphs = font.maxp().map_err(font_error)?.num_glyphs();
    if glyph_id >= max_glyphs {
        return Ok(Value::Null);
    }
    let metrics = match font.hmtx() {
        Ok(metrics) => metrics,
        Err(_) => return Ok(Value::Null),
    };
    let glyph_id = GlyphId::new(glyph_id as u32);
    let value = match field {
        HorizontalMetricField::AdvanceWidth => metrics.advance(glyph_id).map(|value| json!(value)),
        HorizontalMetricField::SideBearing => {
            metrics.side_bearing(glyph_id).map(|value| json!(value))
        }
    };
    Ok(value.unwrap_or(Value::Null))
}

fn resolve_cmap(font: &FontRef<'_>, codepoint: u32) -> Result<Value, InspectionError> {
    let cmap = match font.cmap() {
        Ok(cmap) => cmap,
        Err(_) => return Ok(Value::Null),
    };
    Ok(cmap
        .map_codepoint(codepoint)
        .map(|glyph_id| json!(glyph_id.to_u32()))
        .unwrap_or(Value::Null))
}

fn resolve_glyph_outline(font: &FontRef<'_>, glyph_id: u16) -> Result<Value, InspectionError> {
    let max_glyphs = font.maxp().map_err(font_error)?.num_glyphs();
    if glyph_id >= max_glyphs {
        return Ok(Value::Null);
    }
    let loca = font.loca(None).map_err(font_error)?;
    let glyf = font.glyf().map_err(font_error)?;
    let glyph = loca
        .get_glyf(GlyphId::new(glyph_id as u32), &glyf)
        .map_err(font_error)?;
    let Some(glyph) = glyph else {
        return Ok(Value::Null);
    };

    match glyph {
        Glyph::Simple(simple) => {
            let points = simple.points().take(MAX_LIST_SIZE + 1).collect::<Vec<_>>();
            if points.len() > MAX_LIST_SIZE {
                return Err(InspectionError::ListLimitExceeded);
            }
            let contours = simple
                .end_pts_of_contours()
                .iter()
                .take(MAX_LIST_SIZE + 1)
                .map(|point| point.get())
                .collect::<Vec<_>>();
            if contours.len() > MAX_LIST_SIZE {
                return Err(InspectionError::ListLimitExceeded);
            }
            Ok(json!({
                "kind": "simple",
                "contours": contours,
                "points": points
                    .into_iter()
                    .map(|point| json!({
                        "x": point.x,
                        "y": point.y,
                        "onCurve": point.on_curve,
                    }))
                    .collect::<Vec<_>>(),
            }))
        }
        Glyph::Composite(composite) => {
            let components = composite
                .component_glyphs_and_flags()
                .take(MAX_LIST_SIZE + 1)
                .map(|(component, flags)| {
                    json!({
                        "gid": component.to_u32(),
                        "flags": flags.bits(),
                    })
                })
                .collect::<Vec<_>>();
            if components.len() > MAX_LIST_SIZE {
                return Err(InspectionError::ListLimitExceeded);
            }
            Ok(json!({
                "kind": "composite",
                "components": components,
            }))
        }
    }
}

fn parse_u16_segment(segment: &str, prefix: &str) -> Result<u16, InspectionError> {
    parse_u32_segment(segment, prefix)?
        .try_into()
        .map_err(|_| InspectionError::InvalidValue(segment.to_owned()))
}

fn parse_u32_segment(segment: &str, prefix: &str) -> Result<u32, InspectionError> {
    let value = segment
        .strip_prefix(&format!("{prefix}="))
        .ok_or_else(|| InspectionError::InvalidPath(segment.to_owned()))?;
    parse_integer(value)
}

fn parse_list_index(segment: &str, prefix: &str) -> Result<usize, InspectionError> {
    let index = parse_u32_segment(segment, prefix)? as usize;
    if index >= MAX_LIST_SIZE {
        return Err(InspectionError::ListLimitExceeded);
    }
    Ok(index)
}

fn parse_variation_axis_field(segment: &str) -> Result<VariationAxisField, InspectionError> {
    match segment {
        "tag" => Ok(VariationAxisField::Tag),
        "minValue" => Ok(VariationAxisField::MinValue),
        "defaultValue" => Ok(VariationAxisField::DefaultValue),
        "maxValue" => Ok(VariationAxisField::MaxValue),
        "flags" => Ok(VariationAxisField::Flags),
        _ => Err(InspectionError::InvalidPath(segment.to_owned())),
    }
}

fn parse_codepoint(segment: &str) -> Result<u32, InspectionError> {
    let value = segment
        .strip_prefix("codepoint=U+")
        .ok_or_else(|| InspectionError::InvalidPath(segment.to_owned()))?;
    u32::from_str_radix(value, 16).map_err(|_| InspectionError::InvalidValue(segment.to_owned()))
}

fn parse_integer(value: &str) -> Result<u32, InspectionError> {
    if let Some(hex) = value.strip_prefix("0x") {
        u32::from_str_radix(hex, 16).map_err(|_| InspectionError::InvalidValue(value.to_owned()))
    } else {
        value
            .parse::<u32>()
            .map_err(|_| InspectionError::InvalidValue(value.to_owned()))
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SfntNameEntry {
    pub name_id: u16,
    pub language: String,
    pub text: String,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SfntSummary {
    pub unicodes: Vec<u32>,
    pub names: Vec<SfntNameEntry>,
    pub gsub_scripts: Vec<String>,
    pub gsub_features: Vec<String>,
    pub gpos_scripts: Vec<String>,
    pub gpos_features: Vec<String>,
}

/// Extract Unicode cmap coverage, decoded `name` table entries, and GSUB/GPOS
/// script & feature tags using `read_fonts` so callers never hand-parse SFNT
/// binary tables.
pub fn inspect_sfnt_summary(bytes: &[u8]) -> SfntSummary {
    let Ok(font) = FontRef::new(bytes) else {
        return SfntSummary::default();
    };
    let mut out = SfntSummary::default();

    if let Ok(cmap) = font.cmap() {
        let mut seen = std::collections::BTreeSet::new();
        for rec in cmap.encoding_records() {
            let platform_id = rec.platform_id();
            let encoding_id = rec.encoding_id();
            let is_unicode = matches!(
                platform_id,
                read_fonts::tables::cmap::PlatformId::Unicode
            ) || (matches!(
                platform_id,
                read_fonts::tables::cmap::PlatformId::Windows
            ) && (encoding_id == 1 || encoding_id == 10));
            if !is_unicode {
                continue;
            }
            if let Ok(sub) = rec.subtable(cmap.offset_data()) {
                for (cp, gid) in sub.iter() {
                    if gid.to_u32() != 0 {
                        seen.insert(cp);
                    }
                }
            }
        }
        out.unicodes = seen.into_iter().collect();
    }

    if let Ok(name) = font.name() {
        let string_data = name.string_data();
        for rec in name.name_record() {
            let platform_id = rec.platform_id();
            let encoding_id = rec.encoding_id();
            let language_id = rec.language_id();
            let supported = platform_id == 0
                || (platform_id == 3 && (encoding_id == 1 || encoding_id == 10))
                || (platform_id == 1 && encoding_id == 0);
            if !supported {
                continue;
            }
            let Ok(decoded) = rec.string(string_data) else {
                continue;
            };
            let text: String = decoded.chars().collect();
            let language = if (platform_id == 3 && language_id == 0x0409)
                || (platform_id == 1 && language_id == 0)
            {
                "en".to_string()
            } else {
                language_id.to_string()
            };
            out.names.push(SfntNameEntry {
                name_id: rec.name_id().to_u16(),
                language,
                text,
            });
        }
    }

    if let Ok(gsub) = font.gsub() {
        if let Ok(scripts) = gsub.script_list() {
            out.gsub_scripts = scripts
                .script_records()
                .iter()
                .map(|r| r.script_tag().to_string())
                .collect();
        }
        if let Ok(features) = gsub.feature_list() {
            out.gsub_features = features
                .feature_records()
                .iter()
                .map(|r| r.feature_tag().to_string())
                .collect();
        }
    }

    if let Ok(gpos) = font.gpos() {
        if let Ok(scripts) = gpos.script_list() {
            out.gpos_scripts = scripts
                .script_records()
                .iter()
                .map(|r| r.script_tag().to_string())
                .collect();
        }
        if let Ok(features) = gpos.feature_list() {
            out.gpos_features = features
                .feature_records()
                .iter()
                .map(|r| r.feature_tag().to_string())
                .collect();
        }
    }

    out
}

fn font_error(error: impl fmt::Debug) -> InspectionError {
    InspectionError::Font(format!("{error:?}"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    /// The test font is built locally by the compilation test
    /// (webapp/compilation-test/output); tests that need it skip without it,
    /// as in CI.
    fn test_font() -> Option<Vec<u8>> {
        let path = concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../webapp/compilation-test/output/2-editing.ttf"
        );
        match std::fs::read(path) {
            Ok(bytes) => Some(bytes),
            Err(_) => {
                eprintln!("skipped: {path} is not built");
                None
            }
        }
    }

    fn build_two_face_collection(test_font: &[u8]) -> Vec<u8> {
        let face_count = 2usize;
        let header_len = 12 + face_count * 4;
        let face_len = test_font.len();
        let mut collection = Vec::with_capacity(header_len + face_count * face_len);

        collection.extend_from_slice(b"ttcf");
        collection.extend_from_slice(&[0x00, 0x01, 0x00, 0x00]);
        collection.extend_from_slice(&(face_count as u32).to_be_bytes());
        for face_index in 0..face_count {
            let offset = header_len + face_index * face_len;
            collection.extend_from_slice(&(offset as u32).to_be_bytes());
        }
        for _ in 0..face_count {
            collection.extend_from_slice(test_font);
        }

        let table_count = u16::from_be_bytes([test_font[4], test_font[5]]) as usize;
        for face_index in 0..face_count {
            let face_offset = header_len + face_index * face_len;
            for table_index in 0..table_count {
                let record_offset = face_offset + 12 + table_index * 16;
                let source_offset = 12 + table_index * 16 + 8;
                let table_offset = u32::from_be_bytes([
                    test_font[source_offset],
                    test_font[source_offset + 1],
                    test_font[source_offset + 2],
                    test_font[source_offset + 3],
                ]);
                collection[record_offset + 8..record_offset + 12]
                    .copy_from_slice(&(table_offset + face_offset as u32).to_be_bytes());
            }
        }

        collection
    }

    #[test]
    fn parses_exact_paths() {
        assert_eq!(
            parse_path("/tables/head/unitsPerEm"),
            Ok(FontPath::UnitsPerEm)
        );
        assert_eq!(
            parse_path(
                "/tables/name/records/platformID=3/encodingID=1/languageID=0x0409/nameID=1/string"
            ),
            Ok(FontPath::Name {
                platform_id: 3,
                encoding_id: 1,
                language_id: 0x0409,
                name_id: 1,
            })
        );
        assert_eq!(
            parse_path("/tables/cmap/codepoint=U+0041/gid"),
            Ok(FontPath::CmapGlyph { codepoint: 0x41 })
        );
        assert_eq!(
            parse_path("/tables/glyf/gid=36/outline"),
            Ok(FontPath::GlyphOutline { glyph_id: 36 })
        );
    }

    #[test]
    fn rejects_unknown_and_unbounded_paths() {
        assert!(matches!(
            parse_path("/tables/head/unknown"),
            Err(InspectionError::InvalidPath(_))
        ));
        assert!(matches!(
            parse_path("/tables/fvar/axes/index=256"),
            Err(InspectionError::ListLimitExceeded)
        ));
        assert!(matches!(
            parse_path("/a/b/c/d/e/f/g/h/i"),
            Err(InspectionError::RecursionLimitExceeded)
        ));
    }

    #[test]
    fn rejects_invalid_font_indexes_and_query_counts() {
        assert!(matches!(
            inspect_font_bytes(&[], 0, &[]),
            Err(InspectionError::Font(_))
        ));
        let paths = vec![FontPath::UnitsPerEm; MAX_QUERY_COUNT + 1];
        assert_eq!(
            inspect_font_bytes(&[], 0, &paths),
            Err(InspectionError::QueryLimitExceeded)
        );
    }

    #[test]
    fn resolves_valid_font_values_in_request_order_deterministically() {
        let Some(test_font) = test_font() else {
            return;
        };
        let paths = vec![
            FontPath::NumGlyphs,
            FontPath::UnitsPerEm,
            FontPath::CmapGlyph { codepoint: 0x41 },
            FontPath::Name {
                platform_id: 3,
                encoding_id: 1,
                language_id: 0x0409,
                name_id: 1,
            },
        ];

        let first = inspect_font_bytes(&test_font, 0, &paths).unwrap();
        let second = inspect_font_bytes(&test_font, 0, &paths).unwrap();

        assert_eq!(first, second);
        assert_eq!(first.values[..3], [json!(1058), json!(1000), json!(1)]);
        // The test font is built locally (compilation-test/output); its family
        // name depends on the instance it was compiled for.
        let family = first.values[3].as_str().unwrap_or_default();
        assert!(family.starts_with("Fustat"), "family name {family:?}");
    }

    #[test]
    fn resolves_each_face_of_a_true_type_collection_and_rejects_invalid_index() {
        let Some(test_font) = test_font() else {
            return;
        };
        let collection = build_two_face_collection(&test_font);
        let paths = [FontPath::UnitsPerEm];

        assert_eq!(
            inspect_font_bytes(&collection, 0, &paths).unwrap().values,
            vec![json!(1000)]
        );
        assert_eq!(
            inspect_font_bytes(&collection, 1, &paths).unwrap().values,
            vec![json!(1000)]
        );
        assert!(matches!(
            inspect_font_bytes(&collection, 2, &paths),
            Err(InspectionError::Font(_))
        ));
    }

    #[test]
    fn rejects_truncated_fonts_and_oversized_serialized_output() {
        let Some(test_font) = test_font() else {
            return;
        };
        assert!(matches!(
            inspect_font_bytes(&test_font[..32], 0, &[FontPath::UnitsPerEm]),
            Err(InspectionError::Font(_))
        ));

        let paths = vec![FontPath::GlyphOutline { glyph_id: 404 }; MAX_QUERY_COUNT];
        assert_eq!(
            inspect_font_bytes(&test_font, 0, &paths),
            Err(InspectionError::OutputLimitExceeded)
        );
    }

    #[test]
    fn m33_list_font_children_json_enforces_max_output_bytes() {
        use write_fonts::tables::name::{Name, NameRecord};
        use write_fonts::types::NameId;
        use write_fonts::FontBuilder;

        // Build a minimal TTF with 30 valid name records of 1500 UTF-16BE chars each
        // (3000 raw bytes each, below MAX_RAW_BYTES = 4096, while combined JSON exceeds
        // MAX_OUTPUT_BYTES = 64 KiB because each record emits both `label` and `value.string`).
        let payload = "A".repeat(1500);
        let mut records = Vec::new();
        for idx in 0u16..30 {
            records.push(NameRecord::new(
                3,
                1,
                0x0409,
                NameId::new(256 + idx),
                payload.clone().into(),
            ));
        }
        let mut name = Name::default();
        name.name_record = records.into_iter().collect();
        let mut builder = FontBuilder::new();
        builder
            .add_table(&name)
            .expect("add synthetic name table to builder");
        let font_bytes = builder.build();

        assert_eq!(
            list_font_children_json(&font_bytes, 0, "/tables/name/records", MAX_LIST_SIZE),
            Err(InspectionError::OutputLimitExceeded)
        );
        // A small limit stays well under MAX_OUTPUT_BYTES and succeeds.
        let small = list_font_children_json(&font_bytes, 0, "/tables/name/records", 1)
            .expect("single name record should fit under MAX_OUTPUT_BYTES");
        assert!(small.len() <= MAX_OUTPUT_BYTES);
    }
}


pub mod font_reader {
// Compiled binary font metadata and feature readers using `read-fonts`.

use read_fonts::tables::layout::FeatureParams;
use read_fonts::{FontRef, TableProvider};
use std::collections::{HashMap, HashSet};

pub fn get_glyph_name(font_bytes: &[u8], glyph_id: u16) -> Result<String, String> {
    let font = FontRef::new(font_bytes).map_err(|e| format!("Failed to parse font: {:?}", e))?;
    if let Ok(post) = font.post() {
        if let Some(name) = post.glyph_name(read_fonts::types::GlyphId16::new(glyph_id)) {
            return Ok(name.to_string());
        }
    }
    Ok(format!("glyph{:05}", glyph_id))
}

pub fn get_glyph_order(font_bytes: &[u8]) -> Result<Vec<String>, String> {
    let font = FontRef::new(font_bytes).map_err(|e| format!("Failed to parse font: {:?}", e))?;
    let glyph_count = font
        .maxp()
        .map_err(|e| format!("Failed to read maxp table: {:?}", e))?
        .num_glyphs();
    let mut glyph_order = Vec::with_capacity(glyph_count as usize);
    let post = font.post().ok();
    for gid in 0..glyph_count {
        if let Some(ref post_table) = post {
            if let Some(name) = post_table.glyph_name(read_fonts::types::GlyphId16::new(gid)) {
                glyph_order.push(name.to_string());
                continue;
            }
        }
        glyph_order.push(format!("glyph{:05}", gid));
    }
    Ok(glyph_order)
}

fn lookup_english_name(
    name_table: &read_fonts::tables::name::Name<'_>,
    name_id: read_fonts::types::NameId,
) -> Option<String> {
    name_table
        .name_record()
        .iter()
        .find(|rec| {
            rec.name_id() == name_id
                && rec.platform_id() == 3
                && rec.encoding_id() == 1
                && rec.language_id() == 0x0409
        })
        .and_then(|rec| rec.string(name_table.string_data()).ok())
        .map(|s| s.to_string())
}

fn collect_stylistic_set_names_from_feature_list(
    font: &FontRef<'_>,
    feature_list: &read_fonts::tables::layout::FeatureList<'_>,
    feature_names: &mut HashMap<String, String>,
) {
    let Ok(name_table) = font.name() else {
        return;
    };
    for record in feature_list.feature_records().iter() {
        let tag_str = record.feature_tag().to_string();
        if !tag_str.starts_with("ss") || tag_str.len() != 4 || feature_names.contains_key(&tag_str)
        {
            continue;
        }
        let Ok(feature_table) = record.feature(feature_list.offset_data()) else {
            continue;
        };
        let Some(Ok(FeatureParams::StylisticSet(ss_params))) = feature_table.feature_params()
        else {
            continue;
        };
        if let Some(name_str) = lookup_english_name(&name_table, ss_params.ui_name_id()) {
            feature_names.insert(tag_str, name_str);
        }
    }
}

pub fn get_stylistic_set_names(font_bytes: &[u8]) -> Result<String, String> {
    let font = FontRef::new(font_bytes).map_err(|e| format!("Failed to parse font: {:?}", e))?;
    let mut feature_names: HashMap<String, String> = HashMap::new();
    if let Ok(gsub) = font.gsub() {
        if let Ok(feature_list) = gsub.feature_list() {
            collect_stylistic_set_names_from_feature_list(&font, &feature_list, &mut feature_names);
        }
    }
    if let Ok(gpos) = font.gpos() {
        if let Ok(feature_list) = gpos.feature_list() {
            collect_stylistic_set_names_from_feature_list(&font, &feature_list, &mut feature_names);
        }
    }
    serde_json::to_string(&feature_names)
        .map_err(|e| format!("Failed to serialize feature names: {}", e))
}

fn collect_font_feature_tables(font: &FontRef<'_>) -> HashMap<String, Vec<&'static str>> {
    let mut features: HashMap<String, HashSet<&'static str>> = HashMap::new();
    if let Ok(gsub) = font.gsub() {
        if let Ok(feature_list) = gsub.feature_list() {
            for record in feature_list.feature_records().iter() {
                features
                    .entry(record.feature_tag().to_string())
                    .or_default()
                    .insert("GSUB");
            }
        }
    }
    if let Ok(gpos) = font.gpos() {
        if let Ok(feature_list) = gpos.feature_list() {
            for record in feature_list.feature_records().iter() {
                features
                    .entry(record.feature_tag().to_string())
                    .or_default()
                    .insert("GPOS");
            }
        }
    }
    features
        .into_iter()
        .map(|(tag, tables)| {
            let mut tables_vec: Vec<&'static str> = tables.into_iter().collect();
            tables_vec.sort();
            (tag, tables_vec)
        })
        .collect()
}

pub fn get_font_features_with_tables(font_bytes: &[u8]) -> Result<String, String> {
    let font = FontRef::new(font_bytes).map_err(|e| format!("Failed to parse font: {:?}", e))?;
    let features_with_tables = collect_font_feature_tables(&font);
    serde_json::to_string(&features_with_tables)
        .map_err(|e| format!("Failed to serialize features: {}", e))
}

fn collect_layout_table_language_systems<'a>(
    script_list: read_fonts::tables::layout::ScriptList<'a>,
    feature_list: read_fonts::tables::layout::FeatureList<'a>,
    out: &mut std::collections::BTreeMap<
        String,
        std::collections::BTreeMap<String, std::collections::BTreeSet<String>>,
    >,
) {
    let feature_tags: Vec<String> = feature_list
        .feature_records()
        .iter()
        .map(|r| r.feature_tag().to_string().trim().to_string())
        .collect();

    let record_lang_sys = |lang_sys: read_fonts::tables::layout::LangSys<'_>,
                           set: &mut std::collections::BTreeSet<String>| {
        let req = lang_sys.required_feature_index();
        if req != 0xFFFF {
            if let Some(tag) = feature_tags.get(req as usize) {
                set.insert(tag.clone());
            }
        }
        for idx in lang_sys.feature_indices() {
            if let Some(tag) = feature_tags.get(idx.get() as usize) {
                set.insert(tag.clone());
            }
        }
    };

    for script_record in script_list.script_records() {
        let script_tag = script_record.script_tag().to_string().trim().to_string();
        let Ok(script) = script_record.script(script_list.offset_data()) else {
            continue;
        };
        let langs = out.entry(script_tag).or_default();
        if let Some(Ok(default_lang_sys)) = script.default_lang_sys() {
            let feats = langs.entry("dflt".to_string()).or_default();
            record_lang_sys(default_lang_sys, feats);
        }
        for lang_record in script.lang_sys_records() {
            let Ok(lang_sys) = lang_record.lang_sys(script.offset_data()) else {
                continue;
            };
            let lang_tag = lang_record.lang_sys_tag().to_string().trim().to_string();
            let feats = langs.entry(lang_tag).or_default();
            record_lang_sys(lang_sys, feats);
        }
    }
}

fn collect_font_language_systems(
    font: &FontRef<'_>,
) -> std::collections::BTreeMap<String, std::collections::BTreeMap<String, Vec<String>>> {
    let mut map: std::collections::BTreeMap<
        String,
        std::collections::BTreeMap<String, std::collections::BTreeSet<String>>,
    > = std::collections::BTreeMap::new();
    if let Ok(gsub) = font.gsub() {
        if let (Ok(script_list), Ok(feature_list)) = (gsub.script_list(), gsub.feature_list()) {
            collect_layout_table_language_systems(script_list, feature_list, &mut map);
        }
    }
    if let Ok(gpos) = font.gpos() {
        if let (Ok(script_list), Ok(feature_list)) = (gpos.script_list(), gpos.feature_list()) {
            collect_layout_table_language_systems(script_list, feature_list, &mut map);
        }
    }
    map.into_iter()
        .map(|(script, langs)| {
            let langs_vec = langs
                .into_iter()
                .map(|(lang, feats)| (lang, feats.into_iter().collect()))
                .collect();
            (script, langs_vec)
        })
        .collect()
}

pub fn get_font_language_systems(font_bytes: &[u8]) -> Result<String, String> {
    let font = FontRef::new(font_bytes).map_err(|e| format!("Failed to parse font: {:?}", e))?;
    let language_systems = collect_font_language_systems(&font);
    serde_json::to_string(&language_systems)
        .map_err(|e| format!("Failed to serialize language systems: {}", e))
}

pub fn get_font_axes(font_bytes: &[u8]) -> Result<String, String> {
    let font = FontRef::new(font_bytes).map_err(|e| format!("Failed to parse font: {:?}", e))?;
    let fvar = font
        .fvar()
        .map_err(|e| format!("No fvar table found: {:?}", e))?;
    let name_table = font.name().ok();
    let axes_array = fvar
        .axes()
        .map_err(|e| format!("Failed to read axes: {:?}", e))?;
    let mut axes = Vec::new();
    for axis_record in axes_array.iter() {
        let axis_name = name_table
            .as_ref()
            .and_then(|name| lookup_english_name(name, axis_record.axis_name_id()))
            .unwrap_or_else(|| axis_record.axis_tag().to_string());
        axes.push(serde_json::json!({
            "tag": axis_record.axis_tag().to_string(),
            "name": axis_name,
            "min": axis_record.min_value().to_f64(),
            "max": axis_record.max_value().to_f64(),
            "default": axis_record.default_value().to_f64()
        }));
    }
    serde_json::to_string(&axes).map_err(|e| format!("Failed to serialize axes: {}", e))
}

}
