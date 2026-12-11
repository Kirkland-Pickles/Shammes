use super::{
    folder_key, managed, str_at,
    transaction::{self, Batch, FileRecord, Journal, Signature},
    vdf, Account,
};
use anyhow::{ensure, Context, Result};
use serde_json::{json, Value};
use std::{
    collections::{BTreeMap, BTreeSet},
    fs,
    path::{Path, PathBuf},
    time::UNIX_EPOCH,
};

pub fn legacy(account: &Account, dir: &Path) -> Vec<(PathBuf, Value, PathBuf)> {
    let mut seen = BTreeSet::new();
    let mut records = Vec::new();
    for folder in std::iter::once(dir.to_path_buf()).chain(
        dir.parent()
            .into_iter()
            .flat_map(|p| ["Lib Shammes", "ShammesForge"].map(|name| p.join(name))),
    ) {
        let journal = folder.join("changes.json");
        if !seen.insert(journal.clone()) {
            continue;
        }
        let Ok(bytes) = fs::read(journal) else {
            continue;
        };
        let Ok(data) = serde_json::from_slice::<Value>(&bytes) else {
            continue;
        };
        for file in super::array_at(&data, "files") {
            let path = PathBuf::from(str_at(file, "path"));
            if path.parent().is_some_and(|p| {
                super::folder_key(&p.to_string_lossy())
                    == super::folder_key(&account.grid.to_string_lossy())
            }) {
                if let Some(name) = path.file_name() {
                    let path = account.grid.join(name);
                    if account.ensure_art_path(&path).is_ok() {
                        records.push((path, file.clone(), folder.join("artwork-backups")));
                    }
                }
            }
        }
    }
    records
}

pub fn safe_backup(path: &Path, folder: &Path) -> Result<PathBuf> {
    ensure!(
        path.parent() == Some(folder),
        "Steam undo backup points outside its backup folder"
    );
    let actual = fs::canonicalize(path).context("The original Steam artwork backup is missing")?;
    let expected =
        fs::canonicalize(folder)?.join(path.file_name().context("Invalid backup filename")?);
    ensure!(
        actual == expected && actual.is_file(),
        "Invalid Steam artwork backup"
    );
    Ok(actual)
}

fn file_status(
    path: &Path,
    record: &FileRecord,
    backup_dir: &Path,
) -> Result<Option<Option<PathBuf>>> {
    if transaction::file_signature(path)? != record.after {
        return Ok(None);
    }
    Ok(Some(
        record
            .before
            .as_deref()
            .map(|backup| safe_backup(backup, backup_dir))
            .transpose()?,
    ))
}

pub fn legacy_original(
    path: &Path,
    record: &Value,
    backup_dir: &Path,
) -> Result<Option<Option<PathBuf>>> {
    match fs::metadata(path) {
        Ok(meta) => {
            let modified_ms = meta.modified()?.duration_since(UNIX_EPOCH)?.as_secs_f64() * 1000.0;
            if !meta.is_file()
                || record["size"].as_u64() != Some(meta.len())
                || !record["mtimeMs"]
                    .as_f64()
                    .is_some_and(|mtime| (mtime - modified_ms).abs() <= 0.001)
            {
                return Ok(None);
            }
        }
        Err(error)
            if error.kind() == std::io::ErrorKind::NotFound
                && record.get("size") == Some(&Value::Null) => {}
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(error.into()),
    }
    let backup = record["before"].as_str().filter(|path| !path.is_empty());
    Ok(Some(
        backup
            .map(|path| safe_backup(Path::new(path), backup_dir))
            .transpose()?,
    ))
}

struct Plan {
    batch: Batch,
    dry: bool,
    referenced_icons: BTreeSet<String>,
    deletes: Vec<Value>,
    restores: Vec<Value>,
    skipped: Vec<Value>,
}

impl Plan {
    fn file(
        &mut self,
        path: &Path,
        outcome: Result<Option<Option<PathBuf>>>,
        backup: Option<&Path>,
        verified: Option<Signature>,
    ) -> Result<bool> {
        match outcome {
            Ok(Some(next)) => {
                if next.is_none()
                    && self
                        .referenced_icons
                        .contains(&folder_key(&path.to_string_lossy()))
                {
                    self.skipped.push(
                        json!({"path": path, "why": "a remaining Steam shortcut uses this icon"}),
                    );
                    return Ok(false);
                }
                if next.is_some() {
                    self.restores
                        .push(json!({"path": path, "before": backup, "why": "original artwork"}));
                } else if path.is_file() {
                    self.deletes
                        .push(json!({"path": path, "why": "artwork added by the app"}));
                }
                if !self.dry {
                    self.batch
                        .restore(next.as_deref(), path.to_owned(), verified)?;
                }
                Ok(true)
            }
            Ok(None) => {
                self.skipped
                    .push(json!({"path": path, "why": "artwork changed after the app wrote it"}));
                Ok(false)
            }
            Err(error) => {
                self.skipped
                    .push(json!({"path": path, "why": error.to_string()}));
                Ok(false)
            }
        }
    }
}

pub fn run(account: &Account, dir: &Path, dry: bool) -> Result<Value> {
    let (original, mut entries) = account.entries()?;
    let mut journal = Journal::load(account)?;
    let mut ids = BTreeMap::new();
    for entry in &entries {
        *ids.entry(entry.appid()).or_insert(0) += 1;
    }
    let mut names = BTreeSet::new();
    let remove_ids: BTreeSet<_> = entries
        .iter()
        .filter(|entry| managed(entry) && entry.appid() != 0 && ids[&entry.appid()] == 1)
        .map(|entry| {
            names.insert(entry.text("AppName").to_owned());
            entry.appid()
        })
        .collect();
    let mut restore_fields = Vec::new();
    let mut clear_icons = Vec::new();
    for entry in &mut entries {
        let id = entry.appid();
        let Some(record) = journal.icons.get(&id) else {
            continue;
        };
        if remove_ids.contains(&id) {
            clear_icons.push(id);
            continue;
        }
        if ids[&id] == 1
            && entry.text("Exe") == record.exe
            && entry.text("AppName") == record.name
            && entry.text("LaunchOptions") == record.args
            && entry.text("icon") == record.after
        {
            restore_fields.push(json!({"appid": id, "field": "icon", "before": record.before}));
            names.insert(record.name.clone());
            entry.set_text("icon", &record.before);
            clear_icons.push(id);
        }
    }
    for id in clear_icons {
        journal.icons.remove(&id);
    }
    entries.retain(|entry| !remove_ids.contains(&entry.appid()));
    // Legacy icon field records have no account identity. Keep files that
    // are still referenced after the provable shortcut changes are applied.
    let mut plan = Plan {
        batch: Batch::new(account),
        dry,
        referenced_icons: entries
            .iter()
            .map(|entry| folder_key(entry.text("icon").trim_matches('"')))
            .collect(),
        deletes: Vec::new(),
        restores: Vec::new(),
        skipped: Vec::new(),
    };
    let mut clear_files = Vec::new();
    for (path, record) in &journal.files {
        let outcome = account
            .ensure_art_path(path)
            .and_then(|_| file_status(path, record, &account.undo_dir.join("artwork")));
        if plan.file(path, outcome, record.before.as_deref(), record.after)? {
            clear_files.push(path.clone());
        }
    }
    for (path, record, folder) in legacy(account, dir) {
        if journal.files.contains_key(&path) || journal.handled_legacy.contains(&path) {
            continue;
        }
        let backup = record["before"].as_str().map(Path::new);
        let verified = transaction::file_signature(&path);
        let (outcome, verified) = match verified {
            Ok(verified) => (legacy_original(&path, &record, &folder), verified),
            Err(error) => (Err(error), None),
        };
        if plan.file(&path, outcome, backup, verified)? {
            journal.handled_legacy.insert(path);
        }
    }
    for path in clear_files {
        journal.files.remove(&path);
    }
    if !dry && (!remove_ids.is_empty() || !restore_fields.is_empty()) {
        plan.batch.set_from(
            account.shortcuts.clone(),
            original.as_deref(),
            vdf::dump(&entries)?,
        )?;
    }
    let mut result = json!({
        "removeAppids": remove_ids, "restoreFields": restore_fields,
        "restoreFiles": plan.restores, "deleteFiles": plan.deletes, "skippedFiles": plan.skipped,
        "names": names, "executed": !dry,
    });
    if !dry {
        let (backup, warning) = transaction::commit(account, plan.batch, &journal)?;
        let mut lines = Vec::new();
        if let Some(backup) = &backup {
            lines.push(format!("shortcuts.vdf backed up → {backup}"));
        }
        lines.push(format!("Removed {} shortcut(s).", remove_ids.len()));
        for file in &plan.restores {
            lines.push(format!("Restored {}", str_at(file, "path")));
        }
        for file in &plan.skipped {
            lines.push(format!(
                "Kept {} ({})",
                str_at(file, "path"),
                str_at(file, "why")
            ));
        }
        lines.push(format!("Deleted {} artwork file(s).", plan.deletes.len()));
        result["lines"] = json!(lines);
        result["backup"] = json!(backup);
        result["warning"] = json!(warning);
        result["failedFiles"] = json!([]);
    }
    Ok(result)
}
