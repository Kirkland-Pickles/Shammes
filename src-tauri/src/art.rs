use crate::config::atomic_write;
use crate::images;
use anyhow::{bail, ensure, Context, Result};
use reqwest::{
    blocking::{Client, RequestBuilder},
    redirect, StatusCode, Url,
};
use serde_json::{json, Value};
use std::{
    fs,
    path::Path,
    sync::{LazyLock, Mutex},
    time::Duration,
};

static CLIENT: LazyLock<Client> = LazyLock::new(|| {
    Client::builder()
        .timeout(Duration::from_secs(20))
        .user_agent("Shammes")
        .redirect(redirect::Policy::none())
        .build()
        .expect("HTTP client")
});

fn get(req: RequestBuilder) -> Result<Value> {
    let res = req.send()?;
    match res.status() {
        StatusCode::UNAUTHORIZED => bail!("Invalid SteamGridDB API key."),
        StatusCode::TOO_MANY_REQUESTS => {
            bail!("SteamGridDB rate limit hit. Wait a minute and retry.")
        }
        StatusCode::NOT_FOUND => return Ok(json!([])),
        _ => {}
    }
    let mut response: Value = res.error_for_status()?.json()?;
    Ok(if response.get("data").is_some() {
        response["data"].take()
    } else {
        response
    })
}

fn sgdb(key: &str, segments: &[&str]) -> Result<RequestBuilder> {
    ensure!(!key.is_empty(), "Add a SteamGridDB key in Settings.");
    let mut url = Url::parse("https://www.steamgriddb.com/api/v2")?;
    url.path_segments_mut().unwrap().extend(segments);
    Ok(CLIENT.get(url).bearer_auth(key))
}

fn search(key: &str, term: &str) -> Result<Value> {
    if term.trim().is_empty() {
        return Ok(json!([]));
    }
    get(sgdb(key, &["search", "autocomplete", term.trim()])?)
}

fn list(key: &str, req: &Value, cfg: &Value) -> Result<Value> {
    let id = req["sgdbId"]
        .as_u64()
        .filter(|id| *id > 0)
        .context("Choose a game first.")?;
    let (endpoint, sizes) = match req["kind"].as_str() {
        Some("grid") => ("grids", "600x900,660x930,342x482"),
        Some("wide") => ("grids", "920x430,460x215"),
        Some("hero") => ("heroes", "3840x1240,1920x620,1600x650"),
        Some("icon") => ("icons", ""),
        Some("logo") => ("logos", ""),
        _ => bail!("Invalid artwork type"),
    };
    let mut query = sgdb(key, &[endpoint, "game", &id.to_string()])?
        .query(&[("page", req["page"].as_u64().unwrap_or(0)), ("limit", 30)]);
    let f = req.get("filters").unwrap_or(&cfg["artwork_filters"]);
    let on = |name: &str| {
        f[name].as_bool().unwrap_or_else(|| {
            req.get("filters").is_none() && cfg[format!("include_{name}")] == true
        })
    };
    let tagged = f["untagged"] == false;
    let mut types = vec![];
    if f["static"] != false {
        types.push("static")
    }
    if on("animated") {
        types.push("animated")
    }
    if !types.is_empty() {
        query = query.query(&[("types", types.join(","))])
    }
    for name in ["nsfw", "humor", "epilepsy"] {
        let include =
            on(name) || name != "nsfw" && tagged || name == "epilepsy" && f[name] != false;
        query = query.query(&[(name, if include { "any" } else { "false" })]);
    }
    if tagged {
        let tags = ["nsfw", "humor", "epilepsy"]
            .into_iter()
            .filter(|name| on(name))
            .collect::<Vec<_>>();
        if tags.is_empty() {
            return Ok(json!([]));
        }
        query = query.query(&[("oneoftag", tags.join(","))]);
    }
    for name in ["styles", "dimensions", "mimes"] {
        let value = match f[name].as_array() {
            Some(list) => list
                .iter()
                .filter_map(Value::as_str)
                .collect::<Vec<_>>()
                .join(","),
            None if name == "dimensions" => sizes.to_owned(),
            None => continue,
        };
        if !value.is_empty() {
            query = query.query(&[(name, value)])
        }
    }
    let mut data = get(query)?;
    let list = data
        .as_array_mut()
        .context("Invalid SteamGridDB response")?;
    list.retain(|i| i["url"].is_string());
    for item in list.iter_mut() {
        if item["author"].is_object() {
            item["author"] = item["author"]["name"].clone();
        }
        if !item["thumb"].is_string() {
            item["thumb"] = item["url"].clone()
        }
        item["votes"] =
            json!(item["upvotes"].as_i64().unwrap_or(0) - item["downvotes"].as_i64().unwrap_or(0));
    }
    list.sort_by(|a, b| {
        b["score"]
            .as_f64()
            .partial_cmp(&a["score"].as_f64())
            .unwrap_or(std::cmp::Ordering::Equal)
            .then_with(|| b["votes"].as_i64().cmp(&a["votes"].as_i64()))
    });
    Ok(data)
}

fn preview(file: &str, thumbnail: bool) -> Result<Value> {
    let bytes = images::bounded(fs::File::open(file)?)?;
    let render = if thumbnail {
        images::thumbnail
    } else {
        images::preview
    };
    Ok(Value::String(render(&bytes)?))
}

pub fn download(url: &str) -> Result<Vec<u8>> {
    let url = Url::parse(url)?;
    ensure!(
        matches!(url.scheme(), "http" | "https")
            && url.username().is_empty()
            && url.password().is_none(),
        "Choose an image URL."
    );
    let res = CLIENT.get(url).send()?.error_for_status()?;
    ensure!(
        res.status().is_success(),
        "Could not download the full image."
    );
    let bytes = images::bounded(res)?;
    image::guess_format(&bytes)?;
    Ok(bytes)
}

#[derive(Default)]
pub struct Covers(Mutex<Option<Value>>);
impl Covers {
    pub fn access(&self, dir: &Path, req: &Value, save: bool) -> Result<Value> {
        let file = dir.join("cover-cache.json");
        let mut guard = self.0.lock().unwrap();
        let cache = guard.get_or_insert_with(|| {
            fs::read(&file)
                .ok()
                .and_then(|bytes| serde_json::from_slice::<Value>(&bytes).ok())
                .filter(Value::is_object)
                .unwrap_or(json!({}))
        });
        let mut changed = false;
        for (field, prefix) in [("sgdbId", "id"), ("appid", "steam")] {
            let Some(id) = req[field].as_u64().filter(|id| *id > 0) else {
                continue;
            };
            let key = format!("{prefix}:{id}");
            if !save {
                if cache[&key]["src"].is_string() {
                    return Ok(cache[&key].clone());
                }
            } else if req["src"]
                .as_str()
                .is_some_and(|s| s.starts_with("https://") && s.len() <= 2048)
            {
                let entry = json!({"src":req["src"],"fallback":req["fallback"]});
                if cache[&key] != entry {
                    cache[key] = entry;
                    changed = true;
                }
            }
        }
        if changed {
            atomic_write(&file, &serde_json::to_vec(&cache)?)?
        }
        Ok(if save { json!(changed) } else { Value::Null })
    }
}

pub fn handle(method: &str, arg: &Value, cfg: &Value) -> Result<Value> {
    let key = cfg["api_key"].as_str().unwrap_or("").trim();
    let input = arg.as_str().unwrap_or_default();
    match method {
        "keyValidate" => match search(input.trim(), "Half-Life 2") {
            Ok(data) if data[0]["id"].is_number() => Ok(
                json!({"ok":true,"name":format!("{} [{}]",data[0]["name"].as_str().unwrap_or_default(),data[0]["id"])}),
            ),
            _ => Ok(json!({"ok":false})),
        },
        "sgdbSearch" => search(key, input),
        "sgdbBySteam" => {
            let id = arg
                .as_u64()
                .or_else(|| input.parse().ok())
                .context("Invalid Steam ID")?;
            let data = get(sgdb(key, &["games", "steam", &id.to_string()])?)?;
            Ok(if data.is_array() {
                data[0].clone()
            } else {
                data
            })
        }
        "steamArtworkSearch" => {
            let data = get(CLIENT
                .get("https://store.steampowered.com/api/storesearch/")
                .query(&[("term", input), ("cc", "us"), ("l", "english")]))?;
            Ok(json!(data["items"]
                .as_array()
                .into_iter()
                .flatten()
                .take(25)
                .map(|item| json!({"id":item["id"],"name":item["name"]}))
                .collect::<Vec<_>>()))
        }
        "artList" => list(key, arg, cfg),
        "artThumbnail" | "artPreviewFile" => preview(input, method == "artThumbnail"),
        _ => bail!("Unknown artwork request"),
    }
}
