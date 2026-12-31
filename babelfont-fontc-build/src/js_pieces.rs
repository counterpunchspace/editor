//! Large updates and texts cross between JavaScript and this module in pieces.
//!
//! WebAssembly memory never shrinks, so a glyph of megabytes that is copied
//! whole, only to be read once, costs that much for the rest of the session.
//! Outside WebAssembly (tests) the types are plain Rust ones.

pub use imp::{in_bytes, in_update, js_text, out_bytes, out_bytes_with, InBytes, OutBytes, OutText};

/// Bytes that cross at a time.
#[cfg(target_arch = "wasm32")]
const PIECE_BYTES: usize = 64 * 1024;

#[cfg(target_arch = "wasm32")]
mod imp {
    use super::PIECE_BYTES;
    use counterpunch_core::yjs_utils::EncodedUpdate;
    use js_sys::{JsString, Uint8Array};
    use wasm_bindgen::{JsCast, JsValue};
    use yrs::updates::decoder::{ByteSource, DecoderV1};

    pub type InBytes = Uint8Array;
    pub type OutBytes = Uint8Array;
    pub type OutText = JsString;

    /// An entry of a JavaScript array of byte arrays.
    pub fn in_bytes(value: JsValue) -> InBytes {
        value
            .dyn_into::<Uint8Array>()
            .unwrap_or_else(|value| Uint8Array::new(&value))
    }

    /// An update that stays in JavaScript’s memory while it is read.
    pub struct JsUpdate {
        bytes: Uint8Array,
        len: usize,
    }

    pub fn in_update(bytes: InBytes) -> JsUpdate {
        let len = bytes.length() as usize;
        JsUpdate { bytes, len }
    }

    impl ByteSource for JsUpdate {
        fn len(&self) -> usize {
            self.len
        }
        fn copy_to(&self, start: usize, into: &mut [u8]) {
            if into.len() == self.len {
                self.bytes.copy_to(into);
            } else {
                self.bytes
                    .subarray(start as u32, (start + into.len()) as u32)
                    .copy_to(into);
            }
        }
    }

    impl EncodedUpdate for JsUpdate {
        fn decoder(&self) -> DecoderV1<'_> {
            DecoderV1::from_source(self)
        }
        fn byte_len(&self) -> usize {
            self.len
        }
    }

    pub fn out_bytes(bytes: Vec<u8>) -> OutBytes {
        Uint8Array::from(bytes.as_slice())
    }

    /// Bytes that `write` makes piece by piece: it calls its argument with the
    /// whole length, then the function that gives back with every piece.
    pub fn out_bytes_with(
        write: impl FnOnce(&mut dyn FnMut(usize) -> Box<dyn FnMut(&[u8])>),
    ) -> OutBytes {
        let mut out = None;
        write(&mut |len| {
            let target = Uint8Array::new_with_length(len as u32);
            out = Some(target.clone());
            let mut at = 0u32;
            Box::new(move |piece| {
                if piece.len() == len {
                    return target.copy_from(piece);
                }
                let end = at + piece.len() as u32;
                target.subarray(at, end).copy_from(piece);
                at = end;
            })
        });
        out.unwrap_or_else(|| Uint8Array::new_with_length(0))
    }

    struct TextWriter {
        text: Option<JsString>,
        piece: Vec<u8>,
    }

    impl TextWriter {
        /// Hand over all whole characters.
        fn flush(&mut self) {
            let whole = match std::str::from_utf8(&self.piece) {
                Ok(text) => text,
                Err(error) => unsafe {
                    std::str::from_utf8_unchecked(&self.piece[..error.valid_up_to()])
                },
            };
            let len = whole.len();
            let next = JsString::from(whole);
            self.text = Some(match self.text.take() {
                Some(text) => text.concat(&next),
                None => next,
            });
            self.piece.drain(..len);
        }
    }

    impl std::io::Write for TextWriter {
        fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
            if self.piece.len() >= PIECE_BYTES {
                self.flush();
            }
            let len = buf.len().min(PIECE_BYTES + 4 - self.piece.len());
            self.piece.extend_from_slice(&buf[..len]);
            Ok(len)
        }
        fn flush(&mut self) -> std::io::Result<()> {
            Ok(())
        }
    }

    /// `value` as JSON text.
    pub fn js_text<T: serde::Serialize + ?Sized>(value: &T) -> Result<OutText, serde_json::Error> {
        let mut writer = TextWriter {
            text: None,
            piece: Vec::new(),
        };
        serde_json::to_writer(&mut writer, value)?;
        writer.flush();
        Ok(writer.text.unwrap_or_else(|| JsString::from("")))
    }
}

#[cfg(not(target_arch = "wasm32"))]
mod imp {
    pub type InBytes = Vec<u8>;
    pub type OutBytes = Vec<u8>;
    pub type OutText = String;

    pub fn in_bytes(value: wasm_bindgen::JsValue) -> InBytes {
        js_sys::Uint8Array::new(&value).to_vec()
    }

    pub fn in_update(bytes: InBytes) -> Vec<u8> {
        bytes
    }

    pub fn out_bytes(bytes: Vec<u8>) -> OutBytes {
        bytes
    }

    pub fn out_bytes_with(
        write: impl FnOnce(&mut dyn FnMut(usize) -> Box<dyn FnMut(&[u8])>),
    ) -> OutBytes {
        let out = std::rc::Rc::new(std::cell::RefCell::new(Vec::new()));
        write(&mut |len| {
            out.borrow_mut().reserve_exact(len);
            let target = out.clone();
            Box::new(move |piece| target.borrow_mut().extend_from_slice(piece))
        });
        out.take()
    }

    pub fn js_text<T: serde::Serialize + ?Sized>(value: &T) -> Result<OutText, serde_json::Error> {
        serde_json::to_string(value)
    }
}
