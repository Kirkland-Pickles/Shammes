use anyhow::{ensure, Context, Result};
use serde_json::{json, Value};
use std::{
    env, fs,
    io::Write,
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
};

pub struct Settings {
    pub dir: PathBuf,
    data: Mutex<Arc<Value>>,
    writer: Mutex<()>,
}

pub fn key(path: &str) -> String {
    path.replace('/', "\\")
        .trim_end_matches('\\')
        .to_lowercase()
}

pub fn atomic_write(path: &Path, bytes: &[u8]) -> Result<()> {
    let dir = path.parent().context("Missing destination directory")?;
    fs::create_dir_all(dir)?;
    let mut tmp = tempfile::NamedTempFile::new_in(dir)?;
    tmp.write_all(bytes)?;
    tmp.as_file().sync_all()?;
    tmp.persist(path)?;
    Ok(())
}

fn profiles() -> Result<Vec<PathBuf>> {
    let exe = env::current_exe()?;
    if crate::update::is_portable(&exe) {
        return Ok(vec![exe.with_file_name("Data").join("Shammes")]);
    }
    let root = env::var_os("APPDATA")
        .map(PathBuf::from)
        .filter(|root| root.is_absolute())
        .context("AppData is unavailable")?;
    let current = root.join("Shammes");
    let old = root.join("Lib Shammes");
    let mut dirs = vec![current, old, root.join("ShammesForge")];
    if dirs[1].join("config.json").is_file()
        || (!dirs[0].join("config.json").exists() && dirs[1].is_dir())
    {
        dirs.swap(0, 1);
    }
    Ok(dirs)
}

pub fn wipe(active: Option<&Path>) -> Result<()> {
    let dirs = profiles()?;
    if let Some(active) = active {
        ensure!(
            active == dirs[0],
            "The profile changed. Restart Shammes first."
        );
    }
    for dir in dirs {
        if dir.try_exists()? {
            fs::remove_dir_all(dir)?;
        }
    }
    Ok(())
}

fn defaults() -> Value {
    serde_json::from_str(include_str!("defaults.json")).expect("embedded config")
}

fn merge(cfg: &mut Value, patch: &Value) {
    for (name, default) in defaults().as_object().unwrap() {
        let Some(value) = patch.get(name) else {
            continue;
        };
        if name != "api_key_check"
            && std::mem::discriminant(value) == std::mem::discriminant(default)
        {
            cfg[name] = value.clone();
        }
    }
}

impl Settings {
    pub fn load() -> Result<Self> {
        let dirs = profiles()?;
        let dir = dirs[0].clone();
        let mut cfg = defaults();
        for folder in dirs {
            let file = folder.join("config.json");
            if !file.try_exists()? {
                continue;
            }
            let saved: Value = serde_json::from_slice(&fs::read(&file)?)
                .with_context(|| format!("Cannot read settings in {}", file.display()))?;
            merge(&mut cfg, &saved);
            if saved["api_key_check"].is_object() {
                cfg["api_key_check"] = saved["api_key_check"].clone()
            }
            break;
        }
        if cfg["games_roots"] == json!([]) && cfg["games_root"] != "" {
            cfg["games_roots"] = json!([cfg["games_root"]]);
        }
        for root in cfg["games_roots"].as_array().unwrap().clone() {
            if let Some(root) = root.as_str() {
                let id = key(root);
                if cfg["folder_depths"][&id].is_null() {
                    cfg["folder_depths"][id] = cfg["scan_depth"].clone()
                }
            }
        }
        if let Some(scope) = account_scope(&cfg) {
            for name in ["title_map", "exe_map", "steam_launch"] {
                let map = cfg[name].as_object_mut().unwrap();
                let old: Vec<_> = map
                    .keys()
                    .filter(|k| k.starts_with(r"shortcut:\\"))
                    .cloned()
                    .collect();
                for key in old {
                    let value = map.remove(&key).unwrap();
                    map.entry(format!("{scope}\n{key}")).or_insert(value);
                }
            }
        }
        let filters = &cfg["artwork_filters"];
        if let Some(shared) = ["grid", "wide", "hero", "logo", "icon"]
            .iter()
            .map(|k| &filters[*k])
            .find(|f| f.is_object())
        {
            let mut selected = json!({});
            for name in [
                "animated", "static", "nsfw", "humor", "epilepsy", "untagged",
            ] {
                if shared[name].is_boolean() {
                    selected[name] = shared[name].clone()
                }
            }
            cfg["artwork_filters"] = selected;
        }
        Ok(Self {
            dir,
            data: Mutex::new(Arc::new(cfg)),
            writer: Mutex::new(()),
        })
    }

    pub fn snapshot(&self) -> Result<Arc<Value>> {
        self.data
            .lock()
            .map(|value| Arc::clone(&value))
            .map_err(|_| anyhow::anyhow!("Settings unavailable"))
    }
    pub fn edit(&self, task: impl FnOnce(&mut Value) -> Result<Value>) -> Result<Value> {
        let _writer = self
            .writer
            .lock()
            .map_err(|_| anyhow::anyhow!("Settings unavailable"))?;
        let previous = self.snapshot()?;
        let mut next = (*previous).clone();
        let result = task(&mut next)?;
        if next != *previous {
            atomic_write(
                &self.dir.join("config.json"),
                &serde_json::to_vec_pretty(&next)?,
            )?;
            *self.data.lock().unwrap() = Arc::new(next);
        }
        Ok(result)
    }
}

pub fn patch(cfg: &mut Value, patch: &Value) -> Result<Value> {
    if patch.get("api_key").is_some() && patch["api_key"] != cfg["api_key"] {
        cfg["api_key_check"] = Value::Null
    }
    merge(cfg, patch);
    cfg["games_root"] = cfg["games_roots"][0].as_str().unwrap_or_default().into();
    Ok(cfg.clone())
}

fn account_scope(cfg: &Value) -> Option<String> {
    let root = cfg["steam_path"].as_str().unwrap_or_default();
    let user = cfg["steam_user_id"].as_str().unwrap_or_default();
    (!root.is_empty() && !user.is_empty()).then(|| json!([key(root), user]).to_string())
}

pub fn drafts(cfg: &mut Value, req: &Value) -> Result<Value> {
    let scope = account_scope(cfg).context("Choose a Steam account.")?;
    ensure!(
        req["scope"] == scope,
        "Steam account changed. Artwork choices were not saved."
    );
    let drafts = &mut cfg["steam_art_drafts"];
    let bucket = &mut drafts[&scope];
    if !bucket.is_object() {
        *bucket = json!({});
    }
    let bucket = bucket.as_object_mut().unwrap();
    for (id, item) in req["updates"].as_object().context("Invalid draft")? {
        if item.is_null() {
            bucket.remove(id);
        } else {
            bucket.insert(id.clone(), item.clone());
        }
    }
    if bucket.is_empty() {
        drafts.as_object_mut().unwrap().remove(&scope);
    }
    Ok(Value::Null)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn switching_views_preserves_scoped_drafts_and_rejects_old_accounts() {
        let dir = tempfile::tempdir().unwrap();
        let settings = Settings {
            dir: dir.path().into(),
            data: Mutex::new(Arc::new(defaults())),
            writer: Mutex::new(()),
        };
        let draft = json!({"scope":json!(["c:\\steam","1"]).to_string(),"updates":{"steam:1":{"art":{"grid":{"file":"one.png"}}}}});
        settings
            .edit(|c| patch(c, &json!({"steam_path":"C:/Steam","steam_user_id":"1"})))
            .unwrap();
        std::thread::scope(|threads| {
            threads.spawn(|| settings.edit(|c| drafts(c, &draft)).unwrap());
            threads.spawn(|| {
                settings
                    .edit(|c| patch(c, &json!({"theme":"light"})))
                    .unwrap()
            });
        });
        let changed = settings
            .edit(|c| patch(c, &json!({"startup_library":"desktop","steam_user_id":"2"})))
            .unwrap();
        assert!(settings.edit(|c| drafts(c, &draft)).is_err());
        let disk: Value =
            serde_json::from_slice(&fs::read(dir.path().join("config.json")).unwrap()).unwrap();
        assert_eq!(changed, disk);
        assert_eq!(disk["theme"], "light");
        assert_eq!(
            disk["steam_art_drafts"][draft["scope"].as_str().unwrap()],
            draft["updates"]
        );
    }
}
