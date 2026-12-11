use super::read::missing;
use super::{
    appid, array_at, artwork, by_id, entry_key, find_row, folder_key, managed, quote, shortcut_id,
    shortcut_key, str_at,
    transaction::{self, Batch, FieldRecord, Journal},
    vdf::{self, Field, Object},
    Account,
};
use anyhow::Result;
use serde_json::{json, Value};
use std::{collections::BTreeSet, path::Path};
impl Account {
    pub(super) fn record_icon(&self, journal: &mut Journal, entry: &mut Object, icon: &str) {
        if entry.text("icon") == icon {
            return;
        }
        if !managed(entry) {
            let record = journal
                .icons
                .entry(entry.appid())
                .or_insert_with(|| FieldRecord {
                    exe: entry.text("Exe").into(),
                    name: entry.text("AppName").into(),
                    args: entry.text("LaunchOptions").into(),
                    before: entry.text("icon").into(),
                    after: entry.text("icon").into(),
                });
            if record.after != entry.text("icon")
                || record.exe != entry.text("Exe")
                || record.name != entry.text("AppName")
                || record.args != entry.text("LaunchOptions")
            {
                *record = FieldRecord {
                    exe: entry.text("Exe").into(),
                    name: entry.text("AppName").into(),
                    args: entry.text("LaunchOptions").into(),
                    before: entry.text("icon").into(),
                    after: String::new(),
                };
            }
            record.after = icon.into();
        }
        entry.set_text("icon", icon);
    }
}

pub(super) fn remove_rows(account: &Account, req: &Value) -> Result<Value> {
    let (original, mut entries) = account.entries()?;
    let mut remove = BTreeSet::new();
    for row in array_at(req, "rows") {
        if !account.row_matches(row) {
            continue;
        }
        let Some(idx) = appid(&row["appid"]).and_then(|id| by_id(&entries, id)) else {
            continue;
        };
        let entry = &entries[idx];
        if row["stale"] == true {
            let key = shortcut_key(str_at(row, "exe"), str_at(row, "launchOptions"));
            if key == entry_key(entry) && missing(entry) && managed(entry) {
                remove.insert(idx);
            }
        } else if row["source"] == "shortcut" || managed(entry) {
            remove.insert(idx);
        }
    }
    if remove.is_empty() {
        return Ok(json!({"removed": 0, "backup": null}));
    }
    entries = entries
        .into_iter()
        .enumerate()
        .filter_map(|(idx, entry)| (!remove.contains(&idx)).then_some(entry))
        .collect();
    let mut batch = Batch::new(account);
    batch.set_from(
        account.shortcuts.clone(),
        original.as_deref(),
        vdf::dump(&entries)?,
    )?;
    let journal = Journal::load(account)?;
    let (backup, warning) = transaction::commit(account, batch, &journal)?;
    Ok(json!({"removed": remove.len(), "backup": backup, "warning": warning}))
}

fn cfg_remap(cfg: &mut Value, row: &Value, id: i32) {
    if row["source"] != "shortcut" {
        return;
    }
    let old = folder_key(str_at(row, "folder"));
    let new = folder_key(&format!("shortcut://{id}"));
    let draft_key = format!("{}\n{old}", str_at(row, "steamAccount"));
    for name in ["title_map", "exe_map", "steam_launch"] {
        if let Some(map) = cfg[name].as_object_mut() {
            map.remove(&draft_key);
        }
    }
    if old != new {
        for key in ["sgdb_map", "sgdb_cache"] {
            if let Some(bucket) = cfg[key].as_object_mut() {
                if let Some(value) = bucket.remove(&old) {
                    bucket.insert(new.clone(), value);
                }
            }
        }
    }
    if let Some(id) = row["sgdbId"].as_u64().filter(|id| *id > 0) {
        cfg["sgdb_cache"][new] = json!(id);
    }
}

pub(super) fn write_rows(
    account: &Account,
    req: &Value,
    cfg: &mut Value,
    dir: &Path,
    adding: bool,
) -> Result<Value> {
    let (original, mut entries) = account.entries()?;
    let mut journal = Journal::load(account)?;
    let original_entries = entries.clone();
    let mut batch = Batch::new(account);
    let mut art = artwork::Apply::new(cfg)?;
    let mut rows = Vec::new();
    let mut native_rows = Vec::new();
    let mut added = 0;
    let mut updated = 0;
    let native_requests = if adding {
        array_at(req, "nativeRows")
    } else {
        &[]
    };
    for (input, artwork_only) in array_at(req, "rows")
        .iter()
        .map(|row| (row, false))
        .chain(native_requests.iter().map(|row| (row, true)))
    {
        let mut row = input.clone();
        if !row.is_object() {
            continue;
        }
        let display = str_at(&row, "display").to_owned();
        row["appliedKinds"] = json!([]);
        row["failedKinds"] = json!([]);
        if !account.row_matches(&row) {
            art.reject(
                &mut row,
                "Steam account changed. Refresh the library and try again.",
            );
            if adding && !artwork_only && row["source"] != "steam" {
                continue;
            }
        } else if row["source"] == "steam" {
            art.row(account, &mut journal, &mut batch, &mut row, None)?;
        } else if adding && !artwork_only {
            let Some((idx, was_added, was_updated)) =
                upsert(account, &mut entries, &mut batch, &row, &mut art.lines)?
            else {
                continue;
            };
            added += usize::from(was_added);
            updated += usize::from(was_updated);
            row["shortcutIdx"] = json!(idx);
            row["appid"] = json!(entries[idx].appid());
            row["managed"] = json!(managed(&entries[idx]));
            art.row(
                account,
                &mut journal,
                &mut batch,
                &mut row,
                Some(&mut entries[idx]),
            )?;
        } else if let Some(idx) = find_row(&entries, &row) {
            art.row(
                account,
                &mut journal,
                &mut batch,
                &mut row,
                Some(&mut entries[idx]),
            )?;
        } else {
            art.reject(
                &mut row,
                &format!("{display}: Shortcut is unavailable. Refresh the library and try again."),
            );
        }
        if adding && (artwork_only || row["source"] == "steam") {
            native_rows.push(row)
        } else {
            rows.push(row)
        }
    }
    batch.remember(account, &mut journal, dir)?;
    if original_entries != entries {
        batch.set_from(
            account.shortcuts.clone(),
            original.as_deref(),
            vdf::dump(&entries)?,
        )?;
    }
    let (backup, warning) = transaction::commit(account, batch, &journal)?;
    if let Some(backup) = backup {
        art.lines
            .push(format!("shortcuts.vdf backed up → {backup}"));
    }
    if adding {
        for row in &rows {
            if account.row_matches(row) {
                if let Some(id) = appid(&row["appid"]) {
                    cfg_remap(cfg, row, id as i32);
                }
            }
        }
        art.lines.push(if added + updated > 0 {
            format!("Saved shortcuts.vdf: {added} added, {updated} updated.")
        } else {
            "No shortcut changes needed.".into()
        });
        Ok(
            json!({"rows": rows, "nativeRows": native_rows, "lines": art.lines, "added": added,
            "updated": updated, "artworkSaved": art.saved, "artworkFailed": art.failed, "warning": warning}),
        )
    } else {
        Ok(
            json!({"rows": rows, "lines": art.lines, "saved": art.saved, "failed": art.failed, "warning": warning}),
        )
    }
}

pub(super) fn upsert(
    account: &Account,
    entries: &mut Vec<Object>,
    batch: &mut Batch,
    row: &Value,
    lines: &mut Vec<String>,
) -> Result<Option<(usize, bool, bool)>> {
    let name = str_at(row, "display");
    let exe = str_at(row, "exe");
    if exe.is_empty() || name.is_empty() {
        lines.push(format!("{name}: A game name and executable are required."));
        return Ok(None);
    }
    let explicit = appid(&row["appid"]).and_then(|id| by_id(entries, id));
    if !row["appid"].is_null() && explicit.is_none() {
        lines.push(format!(
            "{name}: Shortcut is unavailable. Refresh the library and try again."
        ));
        return Ok(None);
    }
    let settings = &row["launchSettings"];
    let args = settings["launchOptions"].as_str().unwrap_or_else(|| {
        row["launchOptions"]
            .as_str()
            .or_else(|| explicit.map(|idx| entries[idx].text("LaunchOptions")))
            .unwrap_or_default()
    });
    let key = shortcut_key(exe, args);
    let hits: Vec<_> = entries
        .iter()
        .enumerate()
        .filter_map(|(idx, entry)| (entry_key(entry) == key).then_some(idx))
        .collect();
    if hits.len() > 1
        || (explicit.is_some() && hits.first().is_some_and(|idx| Some(*idx) != explicit))
    {
        lines.push(format!(
            "{name}: That executable and launch options belong to another shortcut."
        ));
        return Ok(None);
    }
    if row["addOnly"] == true && !hits.is_empty() {
        lines.push(format!("{name}: Already in Steam."));
        return Ok(None);
    }
    let old = explicit.or_else(|| hits.first().copied());
    let id = shortcut_id(&quote(exe), name);
    if entries
        .iter()
        .enumerate()
        .any(|(idx, entry)| Some(idx) != old && entry.appid() as u32 == id)
    {
        lines.push(format!(
            "{name}: A shortcut with the same Steam ID already exists."
        ));
        return Ok(None);
    }
    let parent = Path::new(exe.trim_matches('"'))
        .parent()
        .and_then(Path::to_str)
        .unwrap_or_default();
    let start = settings["startDir"].as_str().unwrap_or_else(|| match old {
        Some(idx) if !entries[idx].text("StartDir").is_empty() => entries[idx].text("StartDir"),
        _ => row["startDir"]
            .as_str()
            .filter(|s| !s.is_empty())
            .unwrap_or(parent),
    });
    let new_entry = vdf::entry(name, &quote(exe), start, args, Some("Shammes"));
    let Some(idx) = old else {
        let idx = entries.len();
        entries.push(new_entry);
        lines.push(format!("Added '{name}'."));
        return Ok(Some((idx, true, false)));
    };
    let previous = &entries[idx];
    if !managed(previous) {
        lines.push(format!("'{name}' is already in Steam."));
        return Ok(Some((idx, false, false)));
    }
    let mut next = previous.clone();
    next.set("appid", Field::Int(id as i32));
    for field in ["AppName", "Exe", "StartDir", "LaunchOptions"] {
        next.set_text(field, new_entry.text(field));
    }
    if &next == previous {
        return Ok(Some((idx, false, false)));
    }
    if next.appid() != previous.appid() {
        artwork::copy_renamed(account, batch, previous, &mut next)?;
    }
    entries[idx] = next;
    lines.push(format!("Updated '{name}'."));
    Ok(Some((idx, false, true)))
}
