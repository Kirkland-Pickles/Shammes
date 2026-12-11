use super::{icons, links, path_key, string, write_with_elevation, Folder};
use anyhow::{Context, Result};
use serde_json::json;
use std::{collections::HashMap, fs, io, path::Path};

pub fn cleanup() -> Result<Vec<String>> {
    let _com = links::Com::new()?;
    cleanup_icons(&links::folders()?, &icons::cache_dir()?)
}

fn cleanup_icons(folders: &[Folder], cache: &Path) -> Result<Vec<String>> {
    let mut records = icons::manifest(cache)?;
    let mut failures = Vec::new();
    if records.is_empty() {
        return Ok(failures);
    }
    let icon_keys: HashMap<_, _> = records
        .keys()
        .map(|icon| (path_key(icon), icon.clone()))
        .collect();
    for folder in folders {
        for file in links::shortcut_files(folder, &mut failures) {
            match links::read(&file) {
                Ok(link) => {
                    if let Some(icon) = icon_keys.get(&path_key(Path::new(&link.icon))) {
                        let links = records.entry(icon.clone()).or_default();
                        if !links
                            .iter()
                            .flatten()
                            .any(|link| path_key(link) == path_key(&file))
                        {
                            links.push(Some(file));
                        }
                    }
                }
                Err(err) => failures.push(format!("{}: {err}", file.display())),
            }
        }
    }
    let unscanned = !failures.is_empty();
    records.retain(|icon, paths| {
        if !icons::owns_icon(cache, icon) {
            return true;
        }
        let mut retain = unscanned;
        for file in paths {
            let result = (|| {
                let path = file.as_deref().filter(|file| file.is_file())
                    .context("Shortcut location is unknown, so its icon was kept.")?;
                let link = links::read(path)?;
                if path_key(Path::new(&link.icon)) != path_key(icon) {
                    return Ok(());
                }
                let row = json!({"shortcut": path, "signature": link.signature, "display": links::display_name(path),
                    "exe": link.target, "args": link.args, "admin": link.admin, "icon": "", "iconIndex": 0});
                let saved = write_with_elevation(&row, folders)?;
                links::notify(Some(path), Path::new(string(&saved, "shortcut")));
                Ok::<_, anyhow::Error>(())
            })();
            if let Err(err) = result {
                retain = true;
                failures.push(format!("{}: {err}", file.as_ref().unwrap_or(icon).display()));
            }
        }
        if !retain {
            if let Err(err) = fs::remove_file(icon) {
                if err.kind() != io::ErrorKind::NotFound {
                    failures.push(format!("{}: {err}", icon.display()));
                    retain = true;
                }
            }
        }
        retain
    });
    if records.is_empty() {
        fs::remove_file(cache.join("shortcuts.json"))?;
        let _ = fs::remove_dir(cache);
    } else {
        icons::save_manifest(cache, &records)?;
    }
    Ok(failures)
}
