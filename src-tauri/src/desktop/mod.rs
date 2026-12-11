mod cleanup;
mod elevation;
mod icons;
mod links;

pub use cleanup::cleanup;
pub use elevation::run_shortcut_helper;
pub use icons::{preview, preview_png};

use anyhow::{bail, ensure, Context, Result};
use links::{Destination, Folder};
use serde_json::{json, Map, Value};
use std::{
    collections::{HashMap, HashSet},
    fs, io,
    path::{Path, PathBuf},
};

fn string<'a>(value: &'a Value, key: &str) -> &'a str {
    value[key].as_str().unwrap_or_default()
}

fn has_extension(path: &Path, extension: &str) -> bool {
    path.extension()
        .is_some_and(|ext| ext.eq_ignore_ascii_case(extension))
}

pub fn path_key(file: &Path) -> String {
    if file.as_os_str().is_empty() {
        return String::new();
    }
    let path = file.to_string_lossy();
    let file = Path::new(path.trim_matches('"'));
    let resolved = file
        .canonicalize()
        .or_else(|_| std::path::absolute(file))
        .unwrap_or_else(|_| file.to_owned());
    let win = resolved.to_string_lossy().replace('/', "\\");
    if let Some(unc) = win.strip_prefix(r"\\?\UNC\") {
        return format!(r"\\{}", unc.trim_end_matches('\\')).to_lowercase();
    }
    win.strip_prefix(r"\\?\")
        .unwrap_or(&win)
        .trim_end_matches('\\')
        .to_lowercase()
}

fn choice_key(exe_key: &str, args: &str) -> String {
    let args = args.trim();
    if args.is_empty() {
        exe_key.into()
    } else {
        format!("{exe_key}\n{args}")
    }
}

pub fn scan(args: &[Value], cfg: &Value) -> Result<Value> {
    let _com = links::Com::new()?;
    let mut games = args
        .get(1)
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    if let Some(saved) = cfg["desktop_executables"].as_array() {
        games.extend(
            saved
                .iter()
                .filter(|game| {
                    let exe = Path::new(string(game, "exePath"));
                    exe.is_absolute() && has_extension(exe, "exe") && exe.is_file()
                })
                .cloned(),
        );
    }
    discover(&games, &links::folders()?)
}
pub fn save(args: &[Value], cfg: &mut Value) -> Result<Value> {
    let _com = links::Com::new()?;
    let rows = args
        .first()
        .and_then(Value::as_array)
        .context("Choose shortcuts to apply.")?;
    let results = apply(rows, &links::folders()?, &icons::cache_dir()?);
    update_overrides(cfg, &results);
    Ok(json!(results))
}
pub fn icon(args: &[Value]) -> Result<Value> {
    let file = args
        .first()
        .and_then(Value::as_str)
        .context("Choose an existing icon source.")?;
    let index = args
        .get(1)
        .filter(|value| !value.is_null())
        .map(|value| {
            value
                .as_i64()
                .and_then(|index| i32::try_from(index).ok())
                .context("Invalid icon index.")
        })
        .transpose()?;
    Ok(json!(preview(file, index)?))
}

fn discover(games: &[Value], folders: &[Folder]) -> Result<Value> {
    let mut primary = HashMap::new();
    let mut ordered = Vec::new();
    for game in games.iter().filter(|game| game.is_object()) {
        let exe_key = path_key(Path::new(string(game, "exePath")));
        if exe_key.is_empty() {
            continue;
        }
        let key = choice_key(&exe_key, string(game, "launchOptions"));
        if let std::collections::hash_map::Entry::Vacant(entry) = primary.entry(key.clone()) {
            entry.insert(game);
            ordered.push((key, exe_key, game));
        }
    }
    let mut alternates = HashMap::new();
    for (_, exe_key, game) in &ordered {
        for candidate in game["candidates"].as_array().into_iter().flatten() {
            let alternate = path_key(Path::new(string(candidate, "path")));
            if !alternate.is_empty() {
                let key = choice_key(&alternate, string(game, "launchOptions"));
                alternates
                    .entry(key)
                    .or_insert_with(|| (exe_key.as_str(), *game));
            }
        }
    }
    let mut rows = Vec::new();
    let mut warnings = Vec::new();
    let mut found = HashSet::new();
    let mut visited = HashSet::new();
    for folder in folders {
        for file in links::shortcut_files(folder, &mut warnings) {
            let id = path_key(&file);
            if !visited.insert(id.clone()) {
                continue;
            }
            let link = match links::read(&file) {
                Ok(link) => link,
                Err(err) => {
                    warnings.push(format!("{}: {err}", file.display()));
                    continue;
                }
            };
            let target = path_key(Path::new(&link.target));
            let exact = choice_key(&target, &link.args);
            let matched = primary
                .get(&exact)
                .map(|game| (target.as_str(), *game))
                .or_else(|| alternates.get(&exact).copied())
                .or_else(|| primary.get(&target).map(|game| (target.as_str(), *game)))
                .or_else(|| alternates.get(&target).copied());
            let Some((base, game)) = matched else {
                continue;
            };
            // A launcher with explicit arguments only matches that command.
            // A folder-discovered executable may have additional user variants.
            let key = choice_key(base, &link.args);
            found.insert((
                folder.destination,
                choice_key(base, string(game, "launchOptions")),
            ));
            let mut row = game.clone();
            row["id"] = json!(format!("link:{id}"));
            row["choiceKey"] = json!(key);
            row["shortcut"] = json!(file);
            row["destination"] = json!(folder.destination.name());
            row["display"] = json!(links::display_name(&file));
            row["originalExe"] = json!(link.target);
            row["originalArgs"] = json!(link.args);
            link.fields(&mut row);
            rows.push(row);
        }
    }
    for (key, exe_key, game) in ordered {
        if key == exe_key && found.iter().any(|(_, found_key)| found_key == &key) {
            // The renderer pairs existing variants with their missing destinations.
            continue;
        }
        for destination in [Destination::Desktop, Destination::Programs] {
            if found.contains(&(destination, key.clone())) {
                continue;
            }
            let prefix = if destination == Destination::Desktop {
                ""
            } else {
                "start:"
            };
            let exe = Path::new(string(game, "exePath"));
            let display = game["query"]
                .as_str()
                .filter(|s| !s.is_empty())
                .unwrap_or_else(|| string(game, "displayName"));
            let cwd = game["startDir"]
                .as_str()
                .filter(|s| !s.is_empty())
                .map(Path::new)
                .or_else(|| exe.parent());
            let mut row = game.clone();
            row["id"] = json!(format!("{prefix}exe:{key}"));
            row["choiceKey"] = json!(key);
            row["destination"] = json!(destination.name());
            row["display"] = json!(display);
            row["exe"] = json!(exe);
            row["cwd"] = json!(cwd);
            row["args"] = json!(string(game, "launchOptions"));
            row["admin"] = json!(false);
            row["icon"] = json!("");
            row["iconIndex"] = json!(0);
            rows.push(row);
        }
    }
    Ok(json!({"rows": rows, "warnings": warnings}))
}

fn write_with_elevation(row: &Value, folders: &[Folder]) -> Result<Value> {
    match links::write(row, folders, false) {
        Err(err)
            if links::permission_denied(&err)
                && folders.iter().any(|folder| {
                    folder.shared && folder.contains(Path::new(string(row, "shortcut")))
                }) =>
        {
            elevation::elevate(row)
        }
        result => result,
    }
}

fn apply(rows: &[Value], folders: &[Folder], cache: &Path) -> Vec<Value> {
    let mut records = icons::manifest(cache);
    let mut results = Vec::with_capacity(rows.len());
    for row in rows {
        let id = row["id"].clone();
        let original = row["shortcut"]
            .as_str()
            .filter(|s| !s.is_empty())
            .map(Path::new);
        let result = (|| {
            ensure!(row.is_object(), "Invalid shortcut request.");
            let mut staged = row.clone();
            let choice = &row["iconChoice"];
            if choice.is_object() && choice["keepIcon"] != true {
                staged["icon"] = if choice["exeIcon"] == true {
                    json!("")
                } else {
                    json!(icons::prepare(cache, choice)?)
                };
                staged["iconIndex"] = json!(0);
            }
            let icon = Path::new(string(&staged, "icon"));
            let owned = icons::owns_icon(cache, icon);
            if let Err(err) = &records {
                if owned || icons::owns_icon(cache, Path::new(string(row, "icon"))) {
                    bail!("{err}");
                }
            }
            let mut retain_unknown = false;
            if owned {
                let records = records.as_mut().map_err(|err| anyhow::anyhow!("{err}"))?;
                let links = records.entry(icon.into()).or_default();
                retain_unknown = links.contains(&None);
                if !retain_unknown {
                    links.push(None);
                    icons::save_manifest(cache, records)?;
                }
            }
            let mut saved = write_with_elevation(&staged, folders)?;
            let destination = PathBuf::from(string(&saved, "shortcut"));
            links::notify(original, &destination);
            saved["iconChoice"] = Value::Null;
            saved["originalExe"] = saved["exe"].clone();
            saved["originalArgs"] = saved["args"].clone();
            let mut result = json!({"id": id, "ok": true, "row": saved});
            if let Ok(records) = &mut records {
                let old_key = original.map(path_key);
                let mut changed = owned;
                if let Some(key) = &old_key {
                    for links in records.values_mut() {
                        let count = links.len();
                        links
                            .retain(|link| link.as_ref().is_none_or(|link| &path_key(link) != key));
                        changed |= links.len() != count;
                    }
                }
                if owned {
                    let links = records.entry(icon.into()).or_default();
                    links.retain(|link| link.is_some() || retain_unknown);
                    links.push(Some(destination));
                }
                if changed {
                    if let Err(err) = icons::save_manifest(cache, records) {
                        if owned {
                            let links = records.entry(icon.into()).or_default();
                            if !links.contains(&None) {
                                links.push(None);
                            }
                        }
                        result["warning"] = json!(format!(
                            "Shortcut saved, but icon records could not be saved: {err}"
                        ));
                    }
                }
            }
            Ok(result)
        })();
        results.push(match result {
            Ok(result) => result,
            Err(err) => apply_failure(row, original, err),
        });
    }
    results
}

fn apply_failure(row: &Value, original: Option<&Path>, err: anyhow::Error) -> Value {
    let error = err.to_string();
    let id = &row["id"];
    if let Some(original) = original {
        if fs::symlink_metadata(original).is_err_and(|err| err.kind() == io::ErrorKind::NotFound) {
            return json!({"id": id, "ok": false, "refreshed": true, "row": null,
                "error": "Shortcut no longer exists at this location. Its pending changes were discarded."});
        }
        if err.is::<links::Changed>() {
            return match links::read(original) {
                Ok(link) => {
                    let old_exe = row["originalExe"]
                        .as_str()
                        .unwrap_or_else(|| string(row, "exe"));
                    let old_args = row["originalArgs"]
                        .as_str()
                        .unwrap_or_else(|| string(row, "args"));
                    let new_exe = path_key(Path::new(&link.target));
                    let same_game = choice_key(&new_exe, &link.args)
                        == choice_key(&path_key(Path::new(old_exe)), old_args);
                    let mut fresh = row.clone();
                    fresh["display"] = json!(links::display_name(original));
                    fresh["iconChoice"] = Value::Null;
                    fresh["originalExe"] = json!(link.target);
                    fresh["originalArgs"] = json!(link.args);
                    link.fields(&mut fresh);
                    if !same_game {
                        fresh["exePath"] = json!(link.target);
                        fresh["choiceKey"] = json!(choice_key(&new_exe, &link.args));
                        fresh["sgdbId"] = Value::Null;
                        fresh["sgdbName"] = Value::Null;
                    }
                    json!({"id": id, "ok": false, "refreshed": true, "error": error, "row": fresh})
                }
                Err(refresh) => json!({"id": id, "ok": false, "error": refresh.to_string()}),
            };
        }
    }
    json!({"id": id, "ok": false, "error": error})
}

fn update_overrides(cfg: &mut Value, results: &[Value]) {
    if !cfg["desktop_overrides"].is_object() {
        cfg["desktop_overrides"] = json!({});
    }
    let overrides = cfg["desktop_overrides"].as_object_mut().unwrap();
    for result in results
        .iter()
        .filter(|r| r["ok"] == true || r["refreshed"] == true)
    {
        if let Some(id) = result["id"].as_str() {
            overrides.remove(id);
        }
        let row = &result["row"];
        if let Some(id) = row["id"].as_str() {
            let mut record = Map::new();
            for field in [
                "display",
                "exe",
                "sgdbId",
                "sgdbName",
                "signature",
                "choiceKey",
                "choiceRevision",
            ] {
                if field == "choiceRevision" && result["ok"] != true {
                    continue;
                }
                if let Some(value) = row.get(field) {
                    record.insert(field.into(), value.clone());
                }
            }
            overrides.insert(id.into(), Value::Object(record));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn shared_launcher_keeps_distinct_games_and_draft_keys() -> Result<()> {
        let _com = links::Com::new()?;
        let root = tempfile::tempdir()?;
        let exe = root.path().join("Launcher.exe");
        fs::write(&exe, [])?;
        let folders = [
            Folder {
                path: root.path().join("Desktop"),
                destination: Destination::Desktop,
                shared: false,
            },
            Folder {
                path: root.path().join("Programs"),
                destination: Destination::Programs,
                shared: false,
            },
        ];
        let games = [
            json!({"exePath": exe, "displayName": "One", "launchOptions": "--start one"}),
            json!({"exePath": exe, "displayName": "Two", "launchOptions": "--start two"}),
        ];
        let initial = discover(&games, &folders)?;
        let rows = initial["rows"].as_array().unwrap();
        assert_eq!(rows.len(), 4);
        assert_ne!(rows[0]["choiceKey"], rows[2]["choiceKey"]);
        let mut desktop_one = rows[0].clone();
        desktop_one["args"] = json!("--start one");
        let saved = links::write(&desktop_one, &folders, false)?;
        let next = discover(&games, &folders)?;
        let rows = next["rows"].as_array().unwrap();
        assert_eq!(rows.len(), 4);
        assert_eq!(rows[0]["shortcut"], saved["shortcut"]);
        assert_eq!(rows[0]["choiceKey"], saved["choiceKey"]);
        assert_eq!(
            rows.iter()
                .filter(|row| row["args"] == "--start two")
                .count(),
            2
        );
        Ok(())
    }
}
