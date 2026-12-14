//! HEIC/HEIF helpers: file-name rules and a pure-Rust JPEG conversion.
//!
//! WebView2 / Chromium cannot decode HEIC/HEIF, so HEIC files are converted to
//! JPEG on the Rust side:
//!
//! * [`crate::attachments::import_attachment`] converts a HEIC/HEIF payload
//!   before it is hashed and stored, so newly pasted, dropped or Docmost-
//!   imported photos are written to `blobs` as JPEG;
//! * [`crate::attachments::materialize_note_attachments`] converts legacy
//!   HEIC rows when their note is opened, replacing the row, blob and href
//!   with the JPEG versions.
//!
//! Decoding uses `heic-rs` (pure Rust, no C toolchain, `parallel` disabled) and
//! encoding uses `jpeg-encoder`. A payload that cannot be decoded or encoded
//! yields `None`; callers keep the original HEIC bytes so no data is lost.
//!
//! The conversion is deliberately best-effort: HEIC is a complex container and
//! a single unsupported feature must not make an attachment unopenable.

/// JPEG quality used for converted photos.
///
/// 85 keeps the visual result close to the source while producing a file far
/// smaller than a lossless re-encode; this matches the value validated against
/// a real iPhone HEIC during dependency evaluation (see docs/TECH-SELECTION.md).
const JPEG_QUALITY: u8 = 85;

/// Whether `name` carries a HEIC/HEIF extension (case-insensitive).
///
/// Only the final path component is inspected, so a directory that happens to
/// contain `heic` in its name never matches. A bare `heic` (no dot) and a
/// trailing-dot name are not HEIC files.
pub fn is_heic_file_name(name: &str) -> bool {
    let base = name.rsplit(['/', '\\']).next().unwrap_or(name);
    match base.rsplit_once('.') {
        Some((stem, ext)) if !stem.is_empty() => {
            ext.eq_ignore_ascii_case("heic") || ext.eq_ignore_ascii_case("heif")
        }
        _ => false,
    }
}

/// Replace the extension of `name` with `.jpg`, keeping the stem.
///
/// The directory part (if any) is preserved verbatim. A name without an
/// extension gains one (`photo` → `photo.jpg`).
pub fn jpeg_file_name(name: &str) -> String {
    let separator = name.rfind(['/', '\\']).map(|index| index + 1).unwrap_or(0);
    let (prefix, base) = name.split_at(separator);
    match base.rsplit_once('.') {
        Some((stem, _ext)) if !stem.is_empty() => format!("{prefix}{stem}.jpg"),
        _ => format!("{name}.jpg"),
    }
}

/// Decode HEIC/HEIF `bytes` and re-encode them as a JPEG.
///
/// The decoder is asked for its default `Rgb8` layout, which is what
/// `jpeg-encoder` consumes. Any decode or encode failure (including a layout
/// or dimension the encoder cannot represent) returns `None`; this function
/// never panics on malformed input.
pub fn convert_heic_to_jpeg(bytes: &[u8]) -> Option<Vec<u8>> {
    let options = heic_rs::DecodeOptions::default();
    let image = heic_rs::decode(bytes, &options).ok()?;
    if image.layout != heic_rs::PixelLayout::Rgb8 {
        // The default options request Rgb8; anything else means the decoder
        // chose a layout this encoder would misinterpret.
        return None;
    }
    let width = u16::try_from(image.width).ok()?;
    let height = u16::try_from(image.height).ok()?;
    let mut jpeg = Vec::new();
    let encoder = jpeg_encoder::Encoder::new(&mut jpeg, JPEG_QUALITY);
    encoder
        .encode(&image.data, width, height, jpeg_encoder::ColorType::Rgb)
        .ok()?;
    Some(jpeg)
}
