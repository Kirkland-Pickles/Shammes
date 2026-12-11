mod prepare;
mod providers;

pub(super) use prepare::{copy_renamed, Apply};
pub(super) use providers::official;

use super::{
    find_row, native_id, purge, shortcut_id, str_at,
    transaction::{self, Journal},
    vdf::{self, Object},
    Account,
};
use crate::images::{bounded, preview};
use anyhow::{Context, Result};
use serde_json::{json, Value};
use std::{
    fs,
    path::{Component, Path, PathBuf},
};
const EXTENSIONS: [&str; 4] = ["png", "jpg", "jpeg", "webp"];
const KINDS: [&str; 5] = ["wide", "grid", "hero", "logo", "icon"];
const SUFFIXES: [&str; 5] = ["", "p", "_hero", "_logo", "_icon"];
const CACHE_NAMES: [&str; 5] = ["header", "library_600x900", "library_hero", "logo", "icon"];
const CACHE_INDEX: [&str; 5] = ["3f", "0f", "1f", "2f", "4f"];
fn kind(name: &str) -> Option<usize> {
    KINDS.iter().position(|k| *k == name)
}

fn valid_hash(text: &str) -> bool {
    text.len() == 40 && text.bytes().all(|b| b.is_ascii_hexdigit())
}

pub fn hashed_icon(path: &Path) -> Option<&str> {
    let name = path.file_stem()?.to_str()?;
    (path.extension()?.eq_ignore_ascii_case("jpg") && valid_hash(name)).then_some(name)
}

pub fn is_grid_filename(name: &str) -> bool {
    let Some((stem, ext)) = name.rsplit_once('.') else {
        return false;
    };
    let number = stem.trim_end_matches(|ch: char| !ch.is_ascii_digit());
    if number.parse::<u32>().is_err() {
        return false;
    }
    let suffix = &stem[number.len()..];
    match ext.to_ascii_lowercase().as_str() {
        "json" => suffix.is_empty(),
        "ico" => suffix == "_icon",
        ext => EXTENSIONS.contains(&ext) && SUFFIXES.contains(&suffix),
    }
}

fn entry_stem(entry: &Object) -> u32 {
    let id = entry.appid() as u32;
    if id == 0 {
        shortcut_id(entry.text("Exe"), entry.text("AppName"))
    } else {
        id
    }
}

fn asset_dir(root: &Path, id: u32) -> PathBuf {
    root.join("appcache/librarycache").join(id.to_string())
}

fn grid_file(account: &Account, stem: u32, kind: usize, extension: &str) -> PathBuf {
    account
        .grid
        .join(format!("{stem}{}.{extension}", SUFFIXES[kind]))
}

fn logo_file(account: &Account, stem: u32) -> PathBuf {
    account.grid.join(format!("{stem}.json"))
}

fn compatible_file(file: &Path) -> bool {
    file.extension()
        .and_then(|ext| ext.to_str())
        .is_some_and(|ext| {
            EXTENSIONS.contains(&ext.to_ascii_lowercase().as_str())
                || ext.eq_ignore_ascii_case("ico")
        })
        && file.is_file()
}

fn stock_file(account: &Account, stem: u32, kind: usize) -> Option<PathBuf> {
    let app_dir = asset_dir(&account.root, stem);
    let cache = app_dir.parent()?;
    let index_file = cache.join("assetcache.vdf");
    if let Ok(bytes) = fs::read(index_file) {
        if let Ok(root) = vdf::parse(&bytes) {
            let name = root
                .object("")
                .and_then(|o| o.object("0"))
                .and_then(|o| o.object(&stem.to_string()))
                .map(|obj| obj.text(CACHE_INDEX[kind]))
                .unwrap_or_default();
            let relative = Path::new(name);
            if relative
                .components()
                .all(|component| matches!(component, Component::Normal(_)))
            {
                let mapped = app_dir.join(relative);
                if compatible_file(&mapped) {
                    return Some(mapped);
                }
            }
        }
    }
    let name = CACHE_NAMES[kind];
    EXTENSIONS
        .into_iter()
        .flat_map(|ext| {
            [
                app_dir.join(format!("{name}.{ext}")),
                cache.join(format!("{stem}_{name}.{ext}")),
            ]
        })
        .find(|file| compatible_file(file))
}

fn row_entry(account: &Account, row: &Value) -> Result<Option<Object>> {
    if !account.row_matches(row) {
        return Ok(None);
    }
    let entries = account.cached_entries()?;
    Ok(find_row(&entries, row).map(|idx| entries[idx].clone()))
}

pub fn current(account: &Account, dir: &Path, req: &Value) -> Result<Value> {
    let row = &req["row"];
    let Some(kind) = kind(str_at(req, "kind")) else {
        return Ok(Value::Null);
    };
    let native = row["source"] == "steam";
    let stock = req["stock"] == true;
    if !account.row_matches(row) && !(native && stock && row["steamAccount"].is_null()) {
        return Ok(Value::Null);
    }
    if stock && !native {
        return Ok(Value::Null);
    }
    let entry = if native {
        None
    } else {
        row_entry(account, row)?
    };
    let stem = if native {
        native_id(row)
    } else {
        entry.as_ref().map(entry_stem).or_else(|| {
            let (exe, name) = (str_at(row, "exe"), str_at(row, "display"));
            (row["appid"].is_null() && !exe.is_empty() && !name.is_empty())
                .then(|| shortcut_id(&super::quote(exe), name))
        })
    };
    let Some(stem) = stem else {
        return Ok(Value::Null);
    };
    let icon = entry
        .as_ref()
        .filter(|_| kind == 4)
        .map(|entry| PathBuf::from(entry.text("icon")));
    let mut file = None;
    if !stock {
        file = icon.filter(|p| compatible_file(p)).or_else(|| {
            EXTENSIONS
                .into_iter()
                .map(|ext| grid_file(account, stem, kind, ext))
                .find(|p| compatible_file(p))
        });
    }
    if native && file.is_none() {
        file = stock_file(account, stem, kind);
    }
    let journal = if native && kind == 4 {
        Some(Journal::load(account)?)
    } else {
        None
    };
    if native && kind == 4 && file.is_none() {
        if let Some(journal) = &journal {
            file = journal
                .files
                .keys()
                .find(|p| {
                    p.parent() == Some(asset_dir(&account.root, stem).as_path())
                        && hashed_icon(p).is_some()
                        && account.ensure_art_path(p).is_ok()
                })
                .cloned();
        }
    }
    let Some(mut file) = file else {
        return Ok(Value::Null);
    };
    let mut bytes = None;
    if stock {
        if let Some(record) = journal
            .as_ref()
            .and_then(|journal| journal.files.get(&file))
        {
            let Some(backup) = &record.before else {
                return Ok(Value::Null);
            };
            bytes = Some(bounded(fs::File::open(purge::safe_backup(
                backup,
                &account.undo_dir.join("artwork"),
            )?)?)?);
            file = backup.clone();
        } else if let Some((_, record, folder)) = purge::legacy(account, dir)
            .into_iter()
            .find(|(path, _, _)| *path == file)
        {
            let Some(backup) = record["before"].as_str().map(PathBuf::from) else {
                return Ok(Value::Null);
            };
            bytes = Some(bounded(fs::File::open(purge::safe_backup(
                &backup, &folder,
            )?)?)?);
            file = backup;
        }
    }
    if req["existsOnly"] == true {
        return Ok(json!({"file": file}));
    }
    let bytes = match bytes {
        Some(bytes) => bytes,
        None => bounded(fs::File::open(&file)?)?,
    };
    Ok(json!({"file": file, "url": preview(&bytes)?}))
}

pub fn logo_position(account: &Account, row: &Value) -> Result<Value> {
    if !account.row_matches(row) {
        return Ok(Value::Null);
    }
    let stem = if row["source"] == "steam" {
        native_id(row)
    } else {
        row_entry(account, row)?.as_ref().map(entry_stem)
    };
    let Some(stem) = stem else {
        return Ok(Value::Null);
    };
    let Some(bytes) = transaction::read(&logo_file(account, stem))? else {
        return Ok(Value::Null);
    };
    let data: Value =
        serde_json::from_slice(&bytes).context("Could not read the existing logo position.")?;
    Ok(data["logoPosition"].clone())
}
