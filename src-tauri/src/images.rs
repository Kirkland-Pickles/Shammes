use anyhow::{ensure, Context, Result};
use base64::{engine::general_purpose::STANDARD, Engine};
use image::{DynamicImage, ImageFormat, ImageReader, Limits};
use std::io::{Cursor, Read};
const LIMIT: usize = 32 * 1024 * 1024;
pub fn decode(bytes: &[u8]) -> Result<(ImageFormat, DynamicImage)> {
    let mut reader = ImageReader::new(Cursor::new(bytes)).with_guessed_format()?;
    let format = reader
        .format()
        .context("The artwork is not a supported image.")?;
    let mut limits = Limits::default();
    limits.max_image_width = Some(16384);
    limits.max_image_height = Some(16384);
    limits.max_alloc = Some(128 * 1024 * 1024);
    reader.limits(limits);
    let image = reader
        .decode()
        .context("The artwork is unreadable or exceeds the image size limit.")?;
    Ok((format, image))
}

pub fn bounded(mut input: impl Read) -> Result<Vec<u8>> {
    let mut bytes = Vec::new();
    input
        .by_ref()
        .take((LIMIT + 1) as u64)
        .read_to_end(&mut bytes)?;
    ensure!(
        bytes.len() <= LIMIT,
        "Image exceeds the download size limit."
    );
    Ok(bytes)
}

pub fn encode(image: &DynamicImage, format: ImageFormat) -> Result<Vec<u8>> {
    let mut output = Cursor::new(Vec::new());
    image.write_to(&mut output, format)?;
    Ok(output.into_inner())
}

pub fn thumbnail(bytes: &[u8]) -> Result<String> {
    let (_, image) = decode(bytes)?;
    let png = encode(&image.thumbnail(320, 420), ImageFormat::Png)?;
    Ok(format!("data:image/png;base64,{}", STANDARD.encode(png)))
}

pub fn preview(bytes: &[u8]) -> Result<String> {
    let (format, decoded) = decode(bytes)?;
    let mut converted = Vec::new();
    let (mime, bytes) = match format {
        ImageFormat::Png => ("png", bytes),
        ImageFormat::Jpeg => ("jpeg", bytes),
        ImageFormat::WebP => ("webp", bytes),
        ImageFormat::Gif => ("gif", bytes),
        _ => {
            converted.extend(encode(&decoded, ImageFormat::Png)?);
            ("png", converted.as_slice())
        }
    };
    Ok(format!(
        "data:image/{mime};base64,{}",
        STANDARD.encode(bytes)
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rejects_successful_downloads_that_are_not_images() {
        assert!(decode(b"<!doctype html><title>successful response</title>").is_err());
    }
}
