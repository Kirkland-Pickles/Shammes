use super::{entry_key, install, managed, str_at, Account, Object};
use anyhow::Result;
use serde_json::{json, Value};
use std::{
    fs,
    path::PathBuf,
    sync::{Arc, Mutex},
    time::SystemTime,
};
impl Account {
    pub(super) fn cached_entries(&self) -> Result<Arc<Vec<Object>>> {
        let metadata = match fs::metadata(&self.shortcuts) {
            Ok(metadata) => metadata,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                return Ok(Arc::new(Vec::new()))
            }
            Err(error) => return Err(error.into()),
        };
        let signature = (metadata.modified()?, metadata.len());
        let mut cached = READ_CACHE
            .lock()
            .map_err(|_| anyhow::anyhow!("Steam shortcut cache is unavailable"))?;
        if let Some(cached) = cached
            .as_ref()
            .filter(|cached| cached.path == self.shortcuts && cached.signature == signature)
        {
            return Ok(cached.entries.clone());
        }
        let rows = Arc::new(self.entries()?.1);
        *cached = Some(ReadCache {
            path: self.shortcuts.clone(),
            signature,
            entries: Arc::clone(&rows),
        });
        Ok(rows)
    }
}
struct ReadCache {
    path: PathBuf,
    signature: (SystemTime, u64),
    entries: Arc<Vec<Object>>,
}

static READ_CACHE: Mutex<Option<ReadCache>> = Mutex::new(None);

pub(super) fn invalidate_cache() {
    if let Ok(mut cached) = READ_CACHE.lock() {
        *cached = None;
    }
}

pub(super) fn detect(hint: &Value, cfg: &mut Value) -> Value {
    let Some(path) = install::find(
        hint.as_str()
            .filter(|s| !s.is_empty())
            .unwrap_or(str_at(cfg, "steam_path")),
    ) else {
        return json!({"path": null, "users": []});
    };
    let users = install::users(&path);
    let mut selected = str_at(cfg, "steam_user_id");
    if !users.iter().any(|u| str_at(u, "id") == selected) {
        let active = install::active_user();
        selected = users
            .iter()
            .find(|u| active.as_deref() == u["id"].as_str())
            .or_else(|| {
                users.iter().find(|u| {
                    path.join("userdata")
                        .join(str_at(u, "id"))
                        .join("config/shortcuts.vdf")
                        .is_file()
                })
            })
            .or_else(|| users.first())
            .map(|u| str_at(u, "id"))
            .unwrap_or_default();
    }
    let selected = selected.to_owned();
    cfg["steam_path"] = json!(path);
    cfg["steam_user_id"] = json!(selected);
    json!({"path": path, "users": users})
}

fn row_info(entry: &Object, index: usize, account: &Account) -> Value {
    json!({
        "index": index, "appid": entry.appid(), "appName": entry.text("AppName"), "exe": entry.text("Exe"),
        "shortcutKey": entry_key(entry), "startDir": entry.text("StartDir"), "launchOptions": entry.text("LaunchOptions"),
        "icon": entry.text("icon"), "managed": managed(entry), "steamAccount": account.scope,
    })
}

pub(super) fn missing(entry: &Object) -> bool {
    let exe = entry.text("Exe").trim_matches('"');
    if exe.is_empty() {
        return false;
    }
    match fs::metadata(exe) {
        Ok(metadata) => !metadata.is_file(),
        Err(error) => error.kind() == std::io::ErrorKind::NotFound,
    }
}

pub(super) fn entries(account: &Account) -> Result<Value> {
    let entries = account.cached_entries()?;
    Ok(json!(entries
        .iter()
        .enumerate()
        .map(|(index, entry)| row_info(entry, index, account))
        .collect::<Vec<_>>()))
}
pub(super) fn prune(account: &Account) -> Result<Value> {
    Ok(json!(account.entries()?.1.iter().enumerate().filter(|(_, entry)| managed(entry) && missing(entry))
        .map(|(index, entry)| json!({
            "index": index, "appid": entry.appid(), "display": entry.text("AppName"),
            "exe": entry.text("Exe").trim_matches('"'), "launchOptions": entry.text("LaunchOptions"),
            "steamAccount": account.scope, "stale": true,
        })).collect::<Vec<_>>()))
}
