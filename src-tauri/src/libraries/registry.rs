use super::{bounded_file, digits, entries, env_path, is_extension, json, safe_id, Game};
use anyhow::Result;
use reqwest::Url;
use std::path::{Path, PathBuf};
use winreg::{enums::*, RegKey, HKEY};

const UNINSTALL: &str = r"Software\Microsoft\Windows\CurrentVersion\Uninstall";

fn read_key(hive: HKEY, path: &str, view: u32) -> Option<RegKey> {
    RegKey::predef(hive)
        .open_subkey_with_flags(path, KEY_READ | view)
        .ok()
}

fn value(key: &RegKey, name: &str) -> Option<String> {
    key.get_value::<String, _>(name)
        .ok()
        .filter(|s| !s.is_empty())
}

fn registered_exe(scheme: &str) -> Option<PathBuf> {
    let key = read_key(
        HKEY_CLASSES_ROOT,
        &format!(r"{scheme}\shell\open\command"),
        0,
    )?;
    let command = value(&key, "")?;
    let path = PathBuf::from(command.strip_prefix('"')?.split('"').next()?);
    (path.is_absolute() && is_extension(&path, "exe")).then_some(path)
}

pub(super) fn gog() -> Result<Vec<Game>> {
    let mut rows = Vec::new();
    for hive in [HKEY_LOCAL_MACHINE, HKEY_CURRENT_USER] {
        for view in [KEY_WOW64_64KEY, KEY_WOW64_32KEY] {
            let Some(key) = read_key(hive, UNINSTALL, view) else {
                continue;
            };
            for name in key.enum_keys().filter_map(Result::ok) {
                let Some(id) = name.strip_suffix("_is1").filter(|id| digits(id)) else {
                    continue;
                };
                let Ok(entry) = key.open_subkey_with_flags(&name, KEY_READ | view) else {
                    continue;
                };
                if !value(&entry, "Publisher").is_some_and(|s| s.eq_ignore_ascii_case("GOG.com")) {
                    continue;
                }
                let Some(dir) = value(&entry, "InstallLocation").map(PathBuf::from) else {
                    continue;
                };
                if let Some(game) = gog_manifest(&dir, id, value(&entry, "DisplayName").as_deref())
                {
                    rows.push(game);
                }
            }
        }
    }
    Ok(rows)
}

fn gog_manifest(dir: &Path, id: &str, installed_name: Option<&str>) -> Option<Game> {
    let manifest = json(&dir.join(format!("goggame-{id}.info"))).ok()?;
    if let Some(root) = manifest.get("rootGameId") {
        if let Some(root) = root
            .as_str()
            .map(str::to_owned)
            .or_else(|| root.as_i64().map(|n| n.to_string()))
        {
            if !root.is_empty() && root != id {
                return None;
            }
        }
    }
    let task = manifest["playTasks"].as_array()?.iter().find(|task| {
        task["isPrimary"].as_bool() == Some(true)
            && matches!(task["type"].as_str(), None | Some("" | "FileTask"))
    })?;
    let exe = dir.join(task["path"].as_str()?);
    let start_dir = dir.join(task["workingDir"].as_str().unwrap_or("."));
    let root = dir.canonicalize().ok()?;
    if !is_extension(&exe, "exe")
        || !exe.is_file()
        || !start_dir.is_dir()
        || !exe.canonicalize().ok()?.starts_with(&root)
        || !start_dir.canonicalize().ok()?.starts_with(&root)
    {
        return None;
    }
    let name = installed_name
        .or_else(|| manifest["name"].as_str())
        .filter(|name| !name.is_empty())?;
    let mut game = Game::new(
        &std::path::absolute(exe).ok()?,
        id,
        name,
        task["arguments"].as_str().unwrap_or("").into(),
    );
    game.start_dir = std::path::absolute(start_dir).ok()?;
    Some(game)
}

pub(super) fn epic() -> Result<Vec<Game>> {
    let exe = registered_exe("com.epicgames.launcher").or_else(|| {
        Some(
            env_path("ProgramFiles(x86)")?
                .join("Epic Games/Launcher/Portal/Binaries/Win64/EpicGamesLauncher.exe"),
        )
    });
    let Some(exe) = exe.filter(|path| path.is_file()) else {
        return Ok(Vec::new());
    };
    let data = read_key(
        HKEY_LOCAL_MACHINE,
        r"Software\Epic Games\EpicGamesLauncher",
        KEY_WOW64_32KEY,
    )
    .and_then(|key| value(&key, "AppDataPath"))
    .map(PathBuf::from)
    .or_else(|| Some(env_path("ProgramData")?.join("Epic/EpicGamesLauncher/Data")));
    let Some(dir) = data.filter(|path| path.is_absolute()) else {
        return Ok(Vec::new());
    };
    epic_manifests(&exe, &dir.join("Manifests"))
}

fn epic_manifests(exe: &Path, dir: &Path) -> Result<Vec<Game>> {
    let mut games = Vec::new();
    for item in entries(dir)? {
        let path = item.path();
        if !item.file_type()?.is_file() || !is_extension(&path, "item") {
            continue;
        }
        let Ok(manifest) = json(&path) else { continue };
        let Some(name) = manifest["DisplayName"].as_str().filter(|s| !s.is_empty()) else {
            continue;
        };
        let Some(install) = manifest["InstallLocation"]
            .as_str()
            .map(Path::new)
            .filter(|p| p.is_absolute())
        else {
            continue;
        };
        let Some(target) = manifest["LaunchExecutable"]
            .as_str()
            .filter(|s| !s.is_empty())
        else {
            continue;
        };
        let ids = ["CatalogNamespace", "CatalogItemId", "AppName"]
            .map(|field| manifest[field].as_str().unwrap_or(""));
        if manifest["bIsIncompleteInstall"].as_bool() == Some(true)
            || manifest["MainGameAppName"]
                .as_str()
                .is_some_and(|s| !s.is_empty() && s != ids[2])
            || !ids.iter().all(|id| safe_id(id))
            || !install.join(target).is_file()
        {
            continue;
        }
        let id = ids.map(|id| id.replace(':', "%3A")).join("%3A");
        let args = format!("com.epicgames.launcher://apps/{id}?action=launch&silent=true");
        games.push(Game::new(exe, &id, name, args));
    }
    Ok(games)
}

pub(super) fn ea() -> Result<Vec<Game>> {
    let Some(dir) = env_path("ProgramData").map(|p| p.join("Origin/LocalContent")) else {
        return Ok(Vec::new());
    };
    let exe = registered_exe("eadm")
        .into_iter()
        .chain(
            ["ProgramFiles", "ProgramFiles(x86)"]
                .into_iter()
                .filter_map(env_path)
                .flat_map(|base| {
                    [
                        base.join("Electronic Arts/EA Desktop/EA Desktop/EADesktop.exe"),
                        base.join("Origin/Origin.exe"),
                    ]
                }),
        )
        .find(|exe| exe.is_file());
    let Some(exe) = exe else {
        return Ok(Vec::new());
    };
    let origin = exe
        .file_name()
        .is_some_and(|name| name.eq_ignore_ascii_case("Origin.exe"));
    let mut games = Vec::new();
    for folder in entries(&dir)? {
        if !folder.file_type()?.is_dir() {
            continue;
        }
        for file in entries(&folder.path())? {
            if !file.file_type()?.is_file() || !is_extension(&file.path(), "mfst") {
                continue;
            }
            let data = bounded_file(&file.path(), 4 << 20)?;
            let text = String::from_utf8_lossy(&data);
            let mut url = Url::parse("https://localhost/")?;
            url.set_query(Some(text.trim_start_matches('?')));
            let pairs: Vec<_> = url.query_pairs().collect();
            let get = |field: &str| {
                pairs
                    .iter()
                    .find(|(key, _)| key == field)
                    .map(|(_, v)| v.as_ref())
            };
            let Some(id) = get("id").filter(|id| safe_id(id)) else {
                continue;
            };
            if get("currentstate") != Some("kReadyToStart") {
                continue;
            }
            let uri = if origin {
                format!("origin2://game/launch?offerIds={id}&autoDownload=1&authCode=&cmdParams=")
            } else {
                format!("link2ea://launchgame/{id}")
            };
            games.push(Game::new(
                &exe,
                id,
                &folder.file_name().to_string_lossy(),
                format!("\"{uri}\""),
            ));
        }
    }
    Ok(games)
}

pub(super) fn ubisoft() -> Result<Vec<Game>> {
    let Some(key) = read_key(
        HKEY_LOCAL_MACHINE,
        r"Software\Ubisoft\Launcher",
        KEY_WOW64_32KEY,
    ) else {
        return Ok(Vec::new());
    };
    let Some(exe) = value(&key, "InstallDir").map(|dir| Path::new(&dir).join("upc.exe")) else {
        return Ok(Vec::new());
    };
    if !exe.is_absolute() || !exe.is_file() {
        return Ok(Vec::new());
    }
    let Ok(installs) = key.open_subkey_with_flags("Installs", KEY_READ | KEY_WOW64_32KEY) else {
        return Ok(Vec::new());
    };
    let mut games = Vec::new();
    for id in installs
        .enum_keys()
        .filter_map(Result::ok)
        .filter(|id| digits(id))
    {
        let Ok(install) = installs.open_subkey_with_flags(&id, KEY_READ | KEY_WOW64_32KEY) else {
            continue;
        };
        if !value(&install, "InstallDir").is_some_and(|dir| Path::new(&dir).is_dir()) {
            continue;
        }
        if let Some(name) = read_key(
            HKEY_LOCAL_MACHINE,
            &format!(r"{UNINSTALL}\Uplay Install {id}"),
            KEY_WOW64_32KEY,
        )
        .and_then(|key| value(&key, "DisplayName"))
        {
            games.push(Game::new(
                &exe,
                &id,
                &name,
                format!("uplay://launch/{id}/0"),
            ));
        }
    }
    Ok(games)
}
