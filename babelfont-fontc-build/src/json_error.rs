//! Names the place in a JSON value that a type can't be read from.
//!
//! Tracking the place while reading needs a second copy of every reader
//! (`serde_path_to_error`, 200 KB of the module), so it is found afterwards,
//! by reading ever smaller parts of the value.

use serde::de::DeserializeOwned;
use serde_json::Value;

/// Reads `value`, or says why it can't and where, like `glyphs[3].width`.
pub(crate) fn read<T: DeserializeOwned>(value: &Value) -> Result<T, (String, String)> {
    T::deserialize(value).map_err(|error| {
        let error = error.to_string();
        let error_of = |value: &Value| T::deserialize(value).err().map(|e| e.to_string());
        let place = place(&mut value.clone(), &error, &error_of);
        (error, place)
    })
}

/// Makes `value` as small as it can be while it still has the `error`, and
/// returns the path to what is left.
fn place(value: &mut Value, error: &str, error_of: &dyn Fn(&Value) -> Option<String>) -> String {
    let fails = |value: &Value| error_of(value).as_deref() == Some(error);
    let is_missing = error.starts_with("missing field");
    let mut path = String::new();
    let mut pointer = String::new();
    while let Some(part) = value.pointer_mut(&pointer) {
        match part.take() {
            Value::Object(fields) => {
                let mut with = |others: serde_json::Map<String, Value>| {
                    set(value, &pointer, Value::Object(others));
                    error_of(value)
                };
                let found = fields.keys().find(|key| {
                    let mut others = fields.clone();
                    let part = others.remove(*key);
                    let without = with(others.clone());
                    // Without another field that must be there, it's just that
                    // one that is missing now. An empty list may stand in.
                    let is_needed = is_missing
                        && without.as_ref().is_some_and(|other| {
                            other.starts_with(&format!("missing field `{key}`"))
                        });
                    if is_needed {
                        others.insert(key.to_string(), Value::Array(vec![]));
                        return part.is_some_and(|part| part.is_array()) && with(others).is_none();
                    }
                    without.as_deref() != Some(error)
                });
                let found = found.cloned();
                set(value, &pointer, Value::Object(fields));
                let Some(key) = found else { break };
                if !path.is_empty() {
                    path.push('.');
                }
                path.push_str(&key);
                let key = key.replace('~', "~0").replace('/', "~1");
                pointer.push_str(&format!("/{key}"));
            }
            Value::Array(items) => {
                let mut range = 0..items.len();
                while range.len() > 1 {
                    let middle = range.start + range.len() / 2;
                    let half = items[range.start..middle].to_vec();
                    set(value, &pointer, Value::Array(half));
                    range = if fails(value) {
                        range.start..middle
                    } else {
                        middle..range.end
                    };
                }
                let left = items[range.clone()].to_vec();
                set(value, &pointer, Value::Array(left));
                // The array itself, such as one of the wrong length
                if range.is_empty() || !fails(value) {
                    break;
                }
                path.push_str(&format!("[{}]", range.start));
                pointer.push_str("/0");
            }
            leaf => {
                set(value, &pointer, leaf);
                break;
            }
        }
    }
    path
}

fn set(value: &mut Value, pointer: &str, part: Value) {
    if let Some(place) = value.pointer_mut(pointer) {
        *place = part;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn font(change: impl Fn(&mut Value)) -> Value {
        let mut font = babelfont::Font::new();
        for name in ["a", "b", "c", "d", "e"] {
            let mut glyph = babelfont::Glyph::new(name);
            for id in ["m1", "m2"] {
                let mut layer = babelfont::Layer::new(500.0);
                layer.id = Some(id.to_string());
                glyph.layers.push(layer);
            }
            font.glyphs.push(glyph);
        }
        let mut font = serde_json::to_value(font).unwrap();
        change(&mut font);
        font
    }

    fn place_of(change: impl Fn(&mut Value)) -> String {
        read::<babelfont::Font>(&font(change))
            .expect_err("malformed")
            .1
    }

    #[test]
    fn the_exact_place_of_an_error_is_named() {
        assert!(read::<babelfont::Font>(&font(|_| {})).is_ok());
        let place = place_of(|font| font["glyphs"][3]["layers"][1]["width"] = json!("wide"));
        assert_eq!(place, "glyphs[3].layers[1].width");
        let place = place_of(|font| font["upm"] = json!("many"));
        assert_eq!(place, "upm");
        let place = place_of(|font| {
            font["glyphs"][0]["layers"][1]["anchors"] = json!([{ "x": [], "y": 2, "name": "top" }]);
        });
        assert_eq!(place, "glyphs[0].layers[1].anchors[0].x");
        // The first of two
        let place = place_of(|font| {
            font["glyphs"][4]["layers"][0]["width"] = json!("wide");
            font["glyphs"][1]["layers"][0]["width"] = json!("wide");
        });
        assert_eq!(place, "glyphs[1].layers[0].width");
    }

    #[test]
    fn a_missing_field_is_placed_at_its_object() {
        let place = place_of(|font| {
            font["glyphs"][2].as_object_mut().unwrap().remove("name");
        });
        assert_eq!(place, "glyphs[2]");
        let error = read::<babelfont::Font>(&json!("text")).expect_err("not a font");
        assert_eq!(error.1, "");
    }
}
