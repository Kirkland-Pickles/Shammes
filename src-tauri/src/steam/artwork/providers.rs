use super::{kind, native_id, str_at, transaction, valid_hash, KINDS};
use crate::images::{bounded, decode, encode, preview};
use anyhow::{ensure, Context, Result};
use base64::{engine::general_purpose::STANDARD, Engine};
use image::ImageFormat;
use reqwest::{blocking::Client, StatusCode, Url};
use serde_json::{json, Value};
use std::{collections::BTreeSet, fs, path::Path, time::Duration};
const CDN_NAMES: [&str; 5] = [
    "header.jpg",
    "library_600x900.jpg",
    "library_hero.jpg",
    "logo.png",
    "",
];
const META_KEYS: [&str; 5] = [
    "header_image",
    "library_capsule",
    "library_hero",
    "library_logo",
    "icon",
];

pub(super) fn client() -> Result<Client> {
    Ok(Client::builder()
        .user_agent("Shammes")
        .timeout(Duration::from_secs(20))
        .connect_timeout(Duration::from_secs(10))
        .build()?)
}

pub(super) fn download(client: &Client, url: &str) -> Result<Option<Vec<u8>>> {
    let url = Url::parse(url).context("Enter a valid artwork URL.")?;
    ensure!(
        matches!(url.scheme(), "https" | "http") && url.host_str().is_some(),
        "Enter an HTTP or HTTPS artwork URL."
    );
    let response = client.get(url).send()?;
    if response.status() == StatusCode::NOT_FOUND {
        return Ok(None);
    }
    Ok(Some(bounded(response.error_for_status()?)?))
}

pub(super) fn metadata(client: &Client, key: &str, id: u32) -> Result<Value> {
    ensure!(!key.is_empty(), "SteamGridDB API key is missing.");
    let request = |path: &str| -> Result<Value> {
        let url = format!("https://www.steamgriddb.com/api/v2/{path}");
        let payload: Value = client
            .get(url)
            .bearer_auth(key)
            .send()?
            .error_for_status()?
            .json()?;
        Ok(payload["data"].clone())
    };
    let by_steam = request(&format!("games/steam/{id}"))?;
    let game = by_steam
        .as_array()
        .and_then(|games| games.first())
        .unwrap_or(&by_steam);
    let game = game["id"]
        .as_u64()
        .context("SteamGridDB does not have a match for this game.")?;
    let details = request(&format!("games/id/{game}?platformdata=steam"))?;
    details["external_platform_data"]["steam"]
        .as_array()
        .into_iter()
        .flatten()
        .find(|app| {
            app["id"]
                .as_u64()
                .or_else(|| app["id"].as_str()?.parse().ok())
                == Some(u64::from(id))
        })
        .map(|app| app["metadata"].clone())
        .context("Could not check stock Steam artwork.")
}

pub fn official(req: &Value, cfg: &Value, dir: &Path) -> Result<Value> {
    let Some(id) = native_id(&req["row"]) else {
        return Ok(Value::Null);
    };
    let Some(kind) = kind(str_at(req, "kind")) else {
        return Ok(Value::Null);
    };
    let file = dir
        .join("official-artwork")
        .join(format!("{id}-{}.png", KINDS[kind]));
    if let Ok(bytes) = fs::read(&file) {
        if let Ok(url) = preview(&bytes) {
            return Ok(json!({"file": file, "url": url}));
        }
    }
    let client = client()?;
    let data = metadata(&client, str_at(cfg, "api_key").trim(), id).unwrap_or(Value::Null);
    let key = META_KEYS[kind];
    let full = &data[format!("{key}_full")];
    let mut urls = Vec::new();
    urls.extend(data[key].as_str().map(str::to_owned));
    for item in [&full["image2x"], full.get("image").unwrap_or(full)] {
        urls.extend(item.as_str().map(str::to_owned));
        urls.extend(item["english"].as_str().map(str::to_owned));
        if let Some(map) = item.as_object() {
            urls.extend(map.values().filter_map(Value::as_str).map(str::to_owned));
        }
    }
    if kind == 4 && valid_hash(str_at(&data, "icon")) {
        urls.push(format!(
            "https://cdn.cloudflare.steamstatic.com/steamcommunity/public/images/apps/{id}/{}.jpg",
            data["icon"].as_str().unwrap()
        ));
    } else if kind != 4 {
        urls.push(format!(
            "https://shared.fastly.steamstatic.com/store_item_assets/steam/apps/{id}/{}",
            CDN_NAMES[kind]
        ));
    }
    let mut seen = BTreeSet::new();
    let mut failure = None;
    for url in urls {
        if !Url::parse(&url).is_ok_and(|url| {
            url.scheme() == "https"
                && url
                    .host_str()
                    .is_some_and(|host| host.ends_with(".steamstatic.com"))
        }) || !seen.insert(url.clone())
        {
            continue;
        }
        match download(&client, &url)
            .and_then(|bytes| bytes.map(|bytes| decode(&bytes)).transpose())
        {
            Ok(Some((_, decoded))) => {
                let png = encode(&decoded, ImageFormat::Png)?;
                transaction::atomic(&file, &png)?;
                return Ok(
                    json!({"file": file, "url": format!("data:image/png;base64,{}", STANDARD.encode(png))}),
                );
            }
            Ok(None) => {}
            Err(error) => failure = Some(error),
        }
    }
    if let Some(error) = failure {
        return Err(error.context("Official artwork could not load"));
    }
    Ok(Value::Null)
}
