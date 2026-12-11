use crate::config::key;
use anyhow::Result;
use serde_json::{json, Value};
use std::{
    collections::HashSet,
    fs,
    path::{Path, PathBuf},
    sync::Mutex,
};

const SKIP: &[&str] = &[
    "_redist",
    "redist",
    "redists",
    "_commonredist",
    "commonredist",
    "directx",
    "directx12",
    "dotnet",
    "vcredist",
    "installer",
    "installers",
    "setup",
    "__installer",
    "support",
    "docs",
    "manual",
    "redistributables",
    "easyanticheat",
    "battleye",
    "__redist",
    "prerequisites",
];

fn entries(root: &Path) -> impl Iterator<Item = fs::DirEntry> {
    fs::read_dir(root).into_iter().flatten().flatten()
}

fn folders(root: &Path, depth: u64) -> Vec<PathBuf> {
    let mut dirs = vec![root.to_owned()];
    for _ in 0..depth.min(6) {
        dirs = dirs
            .into_iter()
            .flat_map(|dir| entries(&dir))
            .filter(|e| e.file_type().is_ok_and(|t| t.is_dir()))
            .map(|e| e.path())
            .collect();
    }
    dirs
}

fn executable(path: &Path) -> bool {
    path.extension()
        .is_some_and(|ext| ext.eq_ignore_ascii_case("exe"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn collection_refresh_rescans_and_deep_search_skips_claimed_games() -> Result<()> {
        let root = tempfile::tempdir()?;
        let dir = root.path().join("Game");
        fs::create_dir_all(dir.join("Support"))?;
        let exe = dir.join("Game.EXE");
        fs::write(&exe, [])?;
        fs::write(dir.join("Support/setup.exe"), [])?;
        let cache = ScanCache::default();
        let cfg = json!({"games_roots":[root.path()]});
        let scan = |force| cache.scan(&json!({"force":force}), &cfg, |_, _, _| {});
        assert_eq!(scan(false)?[0]["candidates"].as_array().unwrap().len(), 1);
        fs::write(dir.join("Other.exe"), [])?;
        assert_eq!(scan(false)?[0]["candidates"].as_array().unwrap().len(), 1);
        assert_eq!(scan(true)?[0]["candidates"].as_array().unwrap().len(), 2);
        let extra = find(&json!({"roots":[dir],"claimed":[exe]}));
        assert!(extra["games"]
            .as_array()
            .unwrap()
            .iter()
            .all(|g| g["exePath"] != json!(exe)));
        Ok(())
    }
}

fn walk(root: &Path, deep: bool, seen: &mut HashSet<String>, games: &mut Vec<Value>) -> bool {
    let mut stack = vec![(root.to_owned(), 0)];
    let mut visited = 0;
    while let Some((dir, depth)) = stack.pop() {
        visited += 1;
        if visited > 50000 {
            return true;
        }
        for entry in entries(&dir) {
            let Ok(kind) = entry.file_type() else {
                continue;
            };
            let file = entry.path();
            if kind.is_dir()
                && depth < if deep { 10 } else { 3 }
                && (deep
                    || !SKIP.contains(&entry.file_name().to_string_lossy().to_lowercase().as_str()))
            {
                stack.push((file, depth + 1));
            } else if kind.is_file()
                && executable(&file)
                && seen.insert(key(&file.to_string_lossy()))
            {
                let size = entry.metadata().map(|m| m.len()).unwrap_or_default();
                let candidate = json!({"path":file,"size":size,"depth":depth});
                if deep {
                    games.push(
                        json!({"folder":file,"exePath":file,"startDir":dir,"candidates":[candidate],
                        "score":size,"reason":"selected executable","fromExecutableSearch":true}),
                    );
                } else {
                    games.push(candidate)
                }
                if games.len() >= 10000 {
                    return true;
                }
            }
        }
    }
    false
}

pub fn find(req: &Value) -> Value {
    let mut seen = req["claimed"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .map(key)
        .collect();
    let mut games = vec![];
    let truncated = req["roots"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .any(|root| walk(Path::new(root), true, &mut seen, &mut games));
    games.sort_by_cached_key(|game| key(game["exePath"].as_str().unwrap()));
    json!({"games":games,"truncated":truncated})
}

#[derive(Default)]
pub struct ScanCache(Mutex<Option<(Value, Vec<Value>)>>);
impl ScanCache {
    pub fn scan(
        &self,
        req: &Value,
        cfg: &Value,
        progress: impl Fn(usize, usize, &str),
    ) -> Result<Value> {
        let cache_key = json!([cfg["games_roots"], cfg["folder_depths"]]);
        let mut cache = self
            .0
            .lock()
            .map_err(|_| anyhow::anyhow!("Scan unavailable"))?;
        if req["force"] == true || !cache.as_ref().is_some_and(|(k, _)| k == &cache_key) {
            let mut games = vec![];
            let mut seen = HashSet::new();
            for root in cfg["games_roots"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(Value::as_str)
            {
                if root.is_empty() || !Path::new(root).is_dir() {
                    continue;
                }
                let depth = cfg["folder_depths"][key(root)].as_u64().unwrap_or(1);
                let dirs = folders(Path::new(root), depth);
                for (i, folder) in dirs.iter().enumerate() {
                    if !seen.insert(key(&folder.to_string_lossy())) {
                        continue;
                    }
                    if i % 10 == 0 {
                        progress(i, dirs.len(), &folder.to_string_lossy());
                    }
                    let mut candidates = Vec::new();
                    walk(folder, false, &mut HashSet::new(), &mut candidates);
                    games.push(json!({"folder":folder,"candidates":candidates}));
                }
            }
            progress(0, 0, "");
            *cache = Some((cache_key, games));
        }
        let mut games = cache.as_ref().unwrap().1.clone();
        drop(cache);
        if req["desktop"] != true {
            games.extend(
                cfg["steam_executables"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter(|g| {
                        g["exePath"]
                            .as_str()
                            .is_some_and(|p| executable(Path::new(p)) && Path::new(p).is_file())
                    })
                    .cloned(),
            );
        }
        Ok(Value::Array(games))
    }
}
