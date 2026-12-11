use crate::config::{self, Settings};
use anyhow::{bail, ensure, Context, Result};
use reqwest::{blocking::Client, redirect, StatusCode};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{path::Path, time::Duration};
use windows::{
    core::{HSTRING, PCWSTR},
    Win32::{System::Com::*, UI::Shell::*},
};

fn client() -> Result<Client> {
    Ok(Client::builder()
        .timeout(Duration::from_secs(15))
        .redirect(redirect::Policy::none())
        .user_agent("Shammes")
        .build()?)
}

pub fn featured() -> Result<Value> {
    let data: Value = client()?
        .get("https://store.steampowered.com/api/featured")
        .send()?
        .error_for_status()?
        .json()?;
    Ok(json!(data["featured_win"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|game| game["id"].as_u64())
        .collect::<Vec<_>>()))
}

fn mask(values: &[&str], selection: &Value) -> String {
    values
        .iter()
        .map(|name| {
            if selection
                .as_array()
                .is_some_and(|items| items.iter().any(|i| i == *name))
            {
                '1'
            } else {
                '0'
            }
        })
        .collect()
}

pub fn search(args: &[Value]) -> Result<Value> {
    let [query, page, size, display, filters] = args else {
        bail!("Missing wallpaper filters")
    };
    let page = page
        .as_u64()
        .filter(|page| *page > 0)
        .context("Invalid wallpaper page")?;
    let query: String = query
        .as_str()
        .unwrap_or_default()
        .trim()
        .chars()
        .take(150)
        .collect();
    let purity = mask(&["sfw", "sketchy", "nsfw"], &filters["purity"]);
    let categories = mask(&["general", "anime", "people"], &filters["category"]);
    ensure!(
        purity != "000" && categories != "000",
        "Select a wallpaper category and content filter."
    );
    let mut request = client()?
        .get("https://wallhaven.cc/api/v1/search")
        .query(&[
            ("q", query.as_str()),
            ("purity", &purity),
            ("categories", &categories),
            (
                "sorting",
                if query.is_empty() {
                    "toplist"
                } else {
                    "relevance"
                },
            ),
        ])
        .query(&[("page", page)]);
    if purity.ends_with('1') {
        let key = filters["key"].as_str().unwrap_or_default().trim();
        ensure!(
            !key.is_empty(),
            "Enter a Wallhaven API key for NSFW wallpapers."
        );
        request = request.header("X-API-Key", key);
    }
    if let (Some(width), Some(height)) = (display["width"].as_u64(), display["height"].as_u64()) {
        if size == "exact" || size == "larger" {
            request = request.query(&[(
                if size == "exact" {
                    "resolutions"
                } else {
                    "atleast"
                },
                format!("{width}x{height}"),
            )]);
        }
    }
    let response = request.send()?;
    match response.status() {
        StatusCode::UNAUTHORIZED => bail!("Wallhaven did not accept the API key."),
        StatusCode::TOO_MANY_REQUESTS => bail!("Wallhaven is busy. Try again in a minute."),
        _ => {}
    }
    let data: Value = response.error_for_status()?.json()?;
    let items = data["data"]
        .as_array()
        .context("Invalid Wallhaven response")?
        .iter()
        .filter(|item| {
            filters["purity"]
                .as_array()
                .unwrap()
                .contains(&item["purity"])
                && item["thumbs"]["large"].is_string()
                && item["path"].is_string()
        })
        .map(|item| {
            json!({"id":item["id"],"url":item["path"],"thumb":item["thumbs"]["large"],
            "width":item["dimension_x"],"height":item["dimension_y"]})
        })
        .collect::<Vec<_>>();
    Ok(json!({"items":items,"more":page<data["meta"]["last_page"].as_u64().unwrap_or(page)}))
}

fn apply(dir: &Path, bytes: &[u8], fit: &str) -> Result<()> {
    ensure!(bytes.len() <= 32 * 1024 * 1024, "Image exceeds 32 MB.");
    let extension = match image::guess_format(bytes)? {
        image::ImageFormat::Png => "png",
        image::ImageFormat::Jpeg => "jpg",
        _ => bail!("Choose a PNG or JPEG image."),
    };
    let position = match fit {
        "fill" => DWPOS_FILL,
        "stretch" => DWPOS_STRETCH,
        "fit" => DWPOS_FIT,
        "center" => DWPOS_CENTER,
        _ => bail!("Choose a wallpaper fit."),
    };
    let hash = format!("{:x}", Sha256::digest(bytes));
    let file = dir
        .join("wallpapers")
        .join(format!("Artwork-{}.{extension}", &hash[..16]));
    if std::fs::read(&file).as_deref().ok() != Some(bytes) {
        config::atomic_write(&file, bytes)?
    }
    unsafe {
        CoInitializeEx(None, COINIT_APARTMENTTHREADED).ok()?;
        let result = (|| -> Result<()> {
            let wallpaper: IDesktopWallpaper =
                CoCreateInstance(&DesktopWallpaper, None, CLSCTX_ALL)?;
            let previous = wallpaper.GetPosition()?;
            wallpaper.SetPosition(position)?;
            if let Err(error) =
                wallpaper.SetWallpaper(PCWSTR::null(), &HSTRING::from(file.as_os_str()))
            {
                let _ = wallpaper.SetPosition(previous);
                return Err(error.into());
            }
            Ok(())
        })();
        CoUninitialize();
        result
    }
}

#[tauri::command]
pub async fn wallpaper_source(url: String) -> Result<tauri::ipc::Response, String> {
    tauri::async_runtime::spawn_blocking(move || {
        crate::art::download(&url).map(tauri::ipc::Response::new)
    })
    .await
    .map_err(|e| e.to_string())?
    .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn set_wallpaper(
    request: tauri::ipc::Request<'_>,
    state: tauri::State<'_, Settings>,
) -> Result<(), String> {
    let tauri::ipc::InvokeBody::Raw(bytes) = request.body() else {
        return Err("Invalid wallpaper".into());
    };
    let fit = request
        .headers()
        .get("fit")
        .and_then(|value| value.to_str().ok())
        .unwrap_or("fill")
        .to_owned();
    let dir = state.dir.clone();
    let bytes = bytes.clone();
    tauri::async_runtime::spawn_blocking(move || apply(&dir, &bytes, &fit))
        .await
        .map_err(|e| e.to_string())?
        .map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn content_selection_requires_a_key_only_for_explicit_results() {
        assert_eq!(
            mask(&["sfw", "sketchy", "nsfw"], &json!(["sketchy", "sfw"])),
            "110"
        );
        let result = search(&[
            json!(""),
            json!(1),
            json!("any"),
            Value::Null,
            json!({"purity":["nsfw"],"category":["general"]}),
        ]);
        assert!(result.unwrap_err().to_string().contains("API key"));
    }
}
