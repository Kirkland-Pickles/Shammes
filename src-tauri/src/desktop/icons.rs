use super::{has_extension, links, path_key, string};
use anyhow::{bail, ensure, Context, Result};
use base64::{engine::general_purpose::STANDARD, Engine};
use image::{imageops::FilterType, DynamicImage, ImageFormat, ImageReader, RgbaImage};
use serde_json::Value;
use std::{
    collections::{HashMap, VecDeque},
    env, fs,
    io::{self, Cursor, Read, Write},
    mem::size_of,
    path::{Path, PathBuf},
    ptr,
    sync::{Mutex, OnceLock},
    time::{Duration, SystemTime},
};
use windows::{
    core::PCWSTR,
    Win32::{
        Graphics::Gdi::{
            CreateCompatibleDC, CreateDIBSection, DeleteDC, DeleteObject, SelectObject, BITMAPINFO,
            BITMAPINFOHEADER, BI_RGB, DIB_RGB_COLORS, HBITMAP, HDC, HGDIOBJ,
        },
        Storage::FileSystem::FILE_FLAGS_AND_ATTRIBUTES,
        UI::{
            Shell::{ExtractIconExW, SHGetFileInfoW, SHFILEINFOW, SHGFI_ICON, SHGFI_LARGEICON},
            WindowsAndMessaging::{
                DestroyIcon, DrawIconEx, GetSystemMetrics, DI_NORMAL, HICON, SM_CXICON, SM_CYICON,
            },
        },
    },
};

const LIMIT: u64 = 32 << 20;

pub(super) fn cache_dir() -> Result<PathBuf> {
    let local = env::var_os("LOCALAPPDATA")
        .map(PathBuf::from)
        .filter(|path| path.is_absolute())
        .context("The local app data folder is unavailable.")?;
    let previous = local.join("Lib Shammes").join("Desktop icons");
    Ok(if previous.exists() {
        previous
    } else {
        local.join("Shammes").join("Desktop icons")
    })
}

pub(super) fn owns_icon(cache: &Path, path: &Path) -> bool {
    path.parent()
        .is_some_and(|dir| path_key(dir) == path_key(cache))
        && path
            .file_name()
            .and_then(|s| s.to_str())
            .is_some_and(|name| {
                name.strip_suffix(".ico").is_some_and(|hash| {
                    hash.len() == 64
                        && hash
                            .bytes()
                            .all(|ch| ch.is_ascii_digit() || (b'a'..=b'f').contains(&ch))
                })
            })
}

type Records = HashMap<PathBuf, Vec<Option<PathBuf>>>;

pub(super) fn manifest(cache: &Path) -> Result<Records> {
    match fs::read(cache.join("shortcuts.json")) {
        Ok(bytes) => serde_json::from_slice(&bytes)
            .context("Desktop icon records could not be read. Existing icons were kept."),
        Err(err) if err.kind() == io::ErrorKind::NotFound => Ok(HashMap::new()),
        Err(err) => {
            Err(err).context("Desktop icon records could not be read. Existing icons were kept.")
        }
    }
}

pub(super) fn save_manifest(cache: &Path, records: &Records) -> Result<()> {
    fs::create_dir_all(cache)?;
    let mut temp = tempfile::NamedTempFile::new_in(cache)?;
    serde_json::to_writer_pretty(&mut temp, records)?;
    temp.as_file().sync_all()?;
    temp.persist(cache.join("shortcuts.json"))?;
    Ok(())
}

fn bounded(mut reader: impl Read) -> Result<Vec<u8>> {
    let mut bytes = Vec::new();
    (&mut reader).take(LIMIT + 1).read_to_end(&mut bytes)?;
    ensure!(
        bytes.len() as u64 <= LIMIT,
        "Icon image is too large (maximum 32 MB)."
    );
    Ok(bytes)
}

fn download(url: &str) -> Result<Vec<u8>> {
    let parsed = reqwest::Url::parse(url)?;
    ensure!(parsed.scheme() == "https", "Icon URLs must use HTTPS.");
    let client = reqwest::blocking::Client::builder()
        .https_only(true)
        .timeout(Duration::from_secs(30))
        .build()?;
    let bytes = bounded(client.get(parsed).send()?.error_for_status()?)?;
    Ok(bytes)
}

fn png(image: DynamicImage) -> Result<Vec<u8>> {
    let mut output = Cursor::new(Vec::new());
    image.write_to(&mut output, ImageFormat::Png)?;
    Ok(output.into_inner())
}

fn decode(bytes: &[u8]) -> Result<DynamicImage> {
    let mut reader = ImageReader::new(Cursor::new(bytes)).with_guessed_format()?;
    let mut limits = image::Limits::default();
    limits.max_image_width = Some(16_384);
    limits.max_image_height = Some(16_384);
    limits.max_alloc = Some(128 << 20);
    reader.limits(limits);
    reader
        .decode()
        .context("This image cannot be used as an icon.")
}

fn validate_ico(bytes: &[u8]) -> Option<()> {
    let count = usize::from(u16::from_le_bytes(bytes.get(4..6)?.try_into().ok()?));
    if count == 0 {
        return None;
    }
    let end = 6 + count * 16;
    let entries = bytes.get(6..end)?;
    for entry in entries.as_chunks::<16>().0 {
        let length = u32::from_le_bytes(entry[8..12].try_into().ok()?) as usize;
        let offset = u32::from_le_bytes(entry[12..16].try_into().ok()?) as usize;
        let image = bytes.get(offset..offset.checked_add(length)?)?;
        if offset < end
            || (!image.starts_with(b"\x89PNG\r\n\x1A\n")
                && !(image.len() >= 40
                    && matches!(
                        u32::from_le_bytes(image[..4].try_into().ok()?),
                        40 | 108 | 124
                    )))
        {
            return None;
        }
    }
    Some(())
}

pub(super) fn prepare(cache: &Path, choice: &Value) -> Result<PathBuf> {
    let bytes = match choice["file"].as_str().filter(|path| !path.is_empty()) {
        Some(file) => {
            let path = Path::new(file);
            ensure!(
                path.is_absolute() && path.is_file(),
                "Choose an existing icon source."
            );
            if has_extension(path, "exe") || has_extension(path, "dll") {
                return Ok(path.into());
            }
            bounded(fs::File::open(path)?)?
        }
        None => download(string(choice, "url")).context("Icon download failed.")?,
    };
    let (digest, ico) = if bytes.starts_with(&[0, 0, 1, 0]) {
        validate_ico(&bytes).context("Invalid icon file.")?;
        (links::signature(&bytes), bytes)
    } else {
        let resized = png(decode(&bytes)?.resize_exact(256, 256, FilterType::Lanczos3))?;
        let mut ico = vec![0, 0, 1, 0, 1, 0, 0, 0, 0, 0, 1, 0, 32, 0];
        ico.extend((resized.len() as u32).to_le_bytes());
        ico.extend(22u32.to_le_bytes());
        ico.extend(&resized);
        (links::signature(&resized), ico)
    };
    fs::create_dir_all(cache)?;
    let path = cache.join(format!("{digest}.ico"));
    if !path.exists() {
        let mut temp = tempfile::NamedTempFile::new_in(cache)?;
        temp.write_all(&ico)?;
        temp.as_file().sync_all()?;
        if let Err(err) = temp.persist_noclobber(&path) {
            if err.error.kind() != io::ErrorKind::AlreadyExists {
                return Err(err.into());
            }
        }
    }
    Ok(path)
}

struct Icon(HICON);

impl Drop for Icon {
    fn drop(&mut self) {
        let _ = unsafe { DestroyIcon(self.0) };
    }
}

fn shell_icon(path: &Path, index: Option<i32>) -> Result<Icon> {
    let path = links::wide(path)?;
    if let Some(index) = index {
        let mut icon = HICON::default();
        unsafe { ExtractIconExW(PCWSTR(path.as_ptr()), index, Some(&mut icon), None, 1) };
        if !icon.is_invalid() {
            return Ok(Icon(icon));
        }
        if index != 0 {
            bail!("No icon found in the selected file.");
        }
    }
    let mut info = SHFILEINFOW::default();
    let result = unsafe {
        SHGetFileInfoW(
            PCWSTR(path.as_ptr()),
            FILE_FLAGS_AND_ATTRIBUTES(0),
            Some(&mut info),
            size_of::<SHFILEINFOW>() as u32,
            SHGFI_ICON | SHGFI_LARGEICON,
        )
    };
    ensure!(
        result != 0 && !info.hIcon.is_invalid(),
        "No icon found in the selected file."
    );
    Ok(Icon(info.hIcon))
}

struct Bitmap {
    dc: HDC,
    image: HBITMAP,
    previous: HGDIOBJ,
}

impl Drop for Bitmap {
    fn drop(&mut self) {
        unsafe {
            SelectObject(self.dc, self.previous);
            let _ = DeleteObject(self.image.into());
            let _ = DeleteDC(self.dc);
        }
    }
}

fn rasterize(icon: Icon) -> Result<DynamicImage> {
    let width = unsafe { GetSystemMetrics(SM_CXICON) };
    let height = unsafe { GetSystemMetrics(SM_CYICON) };
    ensure!(
        (1..=512).contains(&width) && (1..=512).contains(&height),
        "Invalid Windows icon dimensions."
    );
    let info = BITMAPINFO {
        bmiHeader: BITMAPINFOHEADER {
            biSize: size_of::<BITMAPINFOHEADER>() as u32,
            biWidth: width,
            biHeight: -height,
            biPlanes: 1,
            biBitCount: 32,
            biCompression: BI_RGB.0,
            ..Default::default()
        },
        ..Default::default()
    };
    let dc = unsafe { CreateCompatibleDC(None) };
    ensure!(
        !dc.is_invalid(),
        "Windows could not draw the selected icon."
    );
    let mut pixels = ptr::null_mut();
    let image =
        match unsafe { CreateDIBSection(Some(dc), &info, DIB_RGB_COLORS, &mut pixels, None, 0) } {
            Ok(image) => image,
            Err(err) => {
                let _ = unsafe { DeleteDC(dc) };
                return Err(err.into());
            }
        };
    let previous = unsafe { SelectObject(dc, image.into()) };
    let bitmap = Bitmap {
        dc,
        image,
        previous,
    };
    ensure!(
        !pixels.is_null() && !previous.is_invalid(),
        "Windows could not draw the selected icon."
    );
    let len = (width * height * 4) as usize;
    let pixels = pixels.cast::<u8>();
    let draw = |background| -> Result<Vec<u8>> {
        // No Rust reference spans the GDI operation that writes the DIB.
        unsafe {
            ptr::write_bytes(pixels, background, len);
            DrawIconEx(dc, 0, 0, icon.0, width, height, 0, None, DI_NORMAL)?;
            windows::Win32::Graphics::Gdi::GdiFlush().ok()?;
            Ok(std::slice::from_raw_parts(pixels, len).to_vec())
        }
    };
    let mut dark = draw(0)?;
    let light = draw(255)?;
    drop(bitmap);
    // The difference between a black and a white background recovers opacity
    // for both alpha-blended resource icons and old AND-mask icons.
    for (dark, light) in dark
        .as_chunks_mut::<4>()
        .0
        .iter_mut()
        .zip(light.as_chunks::<4>().0)
    {
        let delta = light[..3]
            .iter()
            .zip(&dark[..3])
            .map(|(light, dark)| light.saturating_sub(*dark))
            .max()
            .unwrap_or(0);
        let alpha = 255 - delta;
        if alpha > 0 {
            for channel in &mut dark[..3] {
                *channel = ((u16::from(*channel) * 255) / u16::from(alpha)).min(255) as u8;
            }
        }
        dark.swap(0, 2);
        dark[3] = alpha;
    }
    let image = RgbaImage::from_raw(width as u32, height as u32, dark)
        .context("Windows could not draw the selected icon.")?;
    Ok(DynamicImage::ImageRgba8(image))
}

type PreviewKey = (PathBuf, Option<i32>, u64, Option<SystemTime>);
type PreviewCache = VecDeque<(PreviewKey, Vec<u8>)>;

pub fn preview_png(file: &str, index: Option<i32>) -> Result<Vec<u8>> {
    static CACHE: OnceLock<Mutex<PreviewCache>> = OnceLock::new();
    let path = Path::new(file);
    let resource = has_extension(path, "exe") || has_extension(path, "dll");
    let index = if resource {
        index.or(Some(0))
    } else if has_extension(path, "ico") {
        index
    } else {
        None
    };
    let metadata = fs::metadata(path)?;
    ensure!(
        path.is_absolute() && metadata.is_file(),
        "Choose an existing icon source."
    );
    let key = (
        path.to_owned(),
        index,
        metadata.len(),
        metadata.modified().ok(),
    );
    let cache = CACHE.get_or_init(Mutex::default);
    if let Some(cached) = cache.lock().ok().and_then(|entries| {
        entries
            .iter()
            .find(|(at, _)| at == &key)
            .map(|(_, bytes)| bytes.clone())
    }) {
        return Ok(cached);
    }
    let _com = links::Com::new()?;
    let preview = png(rasterize(shell_icon(path, index)?)?)?;
    if let Ok(mut entries) = cache.lock() {
        if entries.len() >= 64 {
            entries.pop_front();
        }
        entries.push_back((key, preview.clone()));
    }
    Ok(preview)
}

pub fn preview(file: &str, index: Option<i32>) -> Result<String> {
    Ok(format!(
        "data:image/png;base64,{}",
        STANDARD.encode(preview_png(file, index)?)
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn prepares_and_previews_a_cached_icon() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let file = dir.path().join("art.png");
        DynamicImage::new_rgba8(12, 12).save(&file)?;
        let cache = dir.path().join("Desktop icons");
        let ico = prepare(&cache, &serde_json::json!({"file": file}))?;
        assert!(owns_icon(&cache, &ico));
        let bytes = fs::read(&ico)?;
        assert!(validate_ico(&bytes).is_some());
        assert!(preview_png(ico.to_str().unwrap(), Some(0))?.starts_with(b"\x89PNG\r\n\x1a\n"));
        Ok(())
    }
}
