use anyhow::Result;
use regex::Regex;
use serde_json::{json, Value};
use std::{
    collections::{BTreeMap, BTreeSet},
    env, fs,
    path::{Path, PathBuf},
};

pub fn valid(path: &Path) -> bool {
    !path.as_os_str().is_empty() && path.join("steam.exe").is_file()
}

pub fn normalize(input: &str) -> PathBuf {
    let input = input.trim().replace('/', std::path::MAIN_SEPARATOR_STR);
    let mut path = PathBuf::from(input);
    if path
        .file_name()
        .is_some_and(|name| name.eq_ignore_ascii_case("steam.exe"))
    {
        path.pop();
    }
    if let Ok(actual) = fs::canonicalize(&path) {
        let actual = actual.to_string_lossy();
        if let Some(unc) = actual.strip_prefix(r"\\?\UNC\") {
            return PathBuf::from(format!(r"\\{unc}"));
        }
        return PathBuf::from(actual.strip_prefix(r"\\?\").unwrap_or(&actual));
    }
    path
}

#[cfg(windows)]
fn registry_paths() -> Vec<String> {
    use winreg::{enums::*, RegKey};
    [
        (HKEY_CURRENT_USER, r"Software\Valve\Steam", "SteamPath"),
        (
            HKEY_LOCAL_MACHINE,
            r"SOFTWARE\WOW6432Node\Valve\Steam",
            "InstallPath",
        ),
        (HKEY_LOCAL_MACHINE, r"SOFTWARE\Valve\Steam", "InstallPath"),
    ]
    .into_iter()
    .filter_map(|(hive, key, value)| {
        RegKey::predef(hive)
            .open_subkey(key)
            .ok()?
            .get_value(value)
            .ok()
    })
    .collect()
}

#[cfg(not(windows))]
fn registry_paths() -> Vec<String> {
    Vec::new()
}

pub fn find(hint: &str) -> Option<PathBuf> {
    let hint = normalize(hint);
    if valid(&hint) {
        return Some(hint);
    }
    let mut candidates: Vec<_> = registry_paths().iter().map(|p| normalize(p)).collect();
    for (variable, fallback) in [
        ("ProgramFiles(x86)", r"C:\Program Files (x86)"),
        ("ProgramFiles", r"C:\Program Files"),
    ] {
        candidates.push(
            PathBuf::from(env::var(variable).unwrap_or_else(|_| fallback.into())).join("Steam"),
        );
    }
    #[cfg(not(windows))]
    if let Some(home) = env::var_os("HOME") {
        let home = PathBuf::from(home);
        candidates.extend([home.join(".steam/steam"), home.join(".local/share/Steam")]);
    }
    candidates
        .into_iter()
        .find(|p| valid(p))
        .map(|p| normalize(&p.to_string_lossy()))
}

pub fn user_valid(user: &str) -> bool {
    !user.is_empty() && user.bytes().all(|byte| byte.is_ascii_digit())
}

pub fn users(path: &Path) -> Vec<Value> {
    let mut names = BTreeMap::new();
    if let Ok(contents) = fs::read_to_string(path.join("config/loginusers.vdf")) {
        let account = Regex::new(r#""(\d{17})"\s*\{([^}]*)\}"#).unwrap();
        let persona = Regex::new(r#""PersonaName"\s+"([^"]*)""#).unwrap();
        for matched in account.captures_iter(&contents) {
            let id: u64 = matched[1].parse().unwrap();
            if let Some(id) = id.checked_sub(76561197960265728).filter(|id| *id > 0) {
                let id = id.to_string();
                let name = persona
                    .captures(&matched[2])
                    .and_then(|m| m.get(1))
                    .map(|v| v.as_str())
                    .filter(|name| !name.is_empty())
                    .unwrap_or(&id);
                names.insert(id.clone(), name.to_owned());
            }
        }
    }
    let ids: BTreeSet<_> = fs::read_dir(path.join("userdata"))
        .into_iter()
        .flatten()
        .filter_map(|dir| {
            let dir = dir.ok()?;
            let id = dir.file_name().into_string().ok()?;
            (dir.file_type().ok()?.is_dir() && user_valid(&id)).then_some(id)
        })
        .collect();
    ids.into_iter()
        .filter(|id| names.is_empty() || names.contains_key(id))
        .map(|id| json!({"id": id, "name": names.get(&id).unwrap_or(&id)}))
        .collect()
}

#[cfg(windows)]
pub fn active_user() -> Option<String> {
    use winreg::{enums::HKEY_CURRENT_USER, RegKey};
    let key = RegKey::predef(HKEY_CURRENT_USER)
        .open_subkey(r"Software\Valve\Steam\ActiveProcess")
        .ok()?;
    let active: u32 = key.get_value("ActiveUser").ok()?;
    (active > 0).then(|| active.to_string())
}

#[cfg(not(windows))]
pub fn active_user() -> Option<String> {
    None
}

pub fn installed(path: &Path) -> Vec<Value> {
    if !valid(path) {
        return Vec::new();
    }
    let paths = Regex::new(r#""(?:path|\d+)"\s+"([^"]+)""#).unwrap();
    let manifest = Regex::new(r"^appmanifest_(\d+)\.acf$").unwrap();
    let name = Regex::new(r#""name"\s+"([^"]+)""#).unwrap();
    let install_dir = Regex::new(r#""installdir"\s+"([^"]+)""#).unwrap();
    let mut libraries = vec![path.to_path_buf()];
    for file in ["steamapps/libraryfolders.vdf", "config/libraryfolders.vdf"] {
        if let Ok(contents) = fs::read_to_string(path.join(file)) {
            for matched in paths.captures_iter(&contents) {
                let folder = PathBuf::from(matched[1].replace(r"\\", r"\"));
                if !libraries.contains(&folder) && folder.is_absolute() && folder.is_dir() {
                    libraries.push(folder);
                }
            }
        }
    }
    let mut games = BTreeMap::new();
    for folder in libraries {
        let apps = folder.join("steamapps");
        for item in fs::read_dir(&apps).into_iter().flatten().flatten() {
            let filename = item.file_name();
            let Some(matched) = manifest.captures(filename.to_str().unwrap_or_default()) else {
                continue;
            };
            let Ok(appid) = matched[1].parse::<u32>() else {
                continue;
            };
            if games.contains_key(&appid) {
                continue;
            }
            let Ok(contents) = fs::read_to_string(item.path()) else {
                continue;
            };
            let title = name
                .captures(&contents)
                .map(|m| m[1].to_owned())
                .unwrap_or_else(|| format!("App {appid}"));
            let folder = install_dir
                .captures(&contents)
                .map(|m| apps.join("common").join(&m[1]))
                .unwrap_or_default();
            games.insert(
                appid,
                (
                    title.to_lowercase(),
                    json!({"appid": appid, "name": title, "installdir": folder}),
                ),
            );
        }
    }
    let mut games: Vec<_> = games.into_values().collect();
    games.sort_by(|a, b| a.0.cmp(&b.0));
    games.into_iter().map(|(_, value)| value).collect()
}

#[cfg(all(windows, not(test)))]
mod process {
    use super::*;
    use anyhow::{ensure, Context};
    use std::{
        os::windows::process::CommandExt,
        process::{Command, Stdio},
        thread,
        time::{Duration, Instant},
    };
    const HIDDEN: u32 = 0x08000000;

    pub fn running() -> Result<bool> {
        crate::process::running("steam.exe")
    }

    pub fn launch(path: &Path) -> Result<()> {
        run(path, &[])
    }

    pub fn close(path: &Path) -> Result<()> {
        run(path, &["-shutdown"])?;
        let deadline = Instant::now() + Duration::from_secs(20);
        while running()? {
            ensure!(
                Instant::now() < deadline,
                "Steam did not exit. Close it before applying changes."
            );
            thread::sleep(Duration::from_millis(300));
        }
        Ok(())
    }

    fn run(path: &Path, args: &[&str]) -> Result<()> {
        ensure!(
            valid(path),
            "Choose a valid Steam installation before applying changes."
        );
        Command::new(path.join("steam.exe"))
            .current_dir(path)
            .args(args)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .creation_flags(HIDDEN)
            .spawn()
            .context("Could not start the Steam executable")?;
        Ok(())
    }
}

#[cfg(any(not(windows), test))]
mod process {
    use super::*;
    pub fn running() -> Result<bool> {
        Ok(false)
    }
    pub fn launch(_: &Path) -> Result<()> {
        Ok(())
    }
    pub fn close(_: &Path) -> Result<()> {
        Ok(())
    }
}

pub fn running() -> Result<bool> {
    process::running()
}

pub fn while_closed<T>(
    path: &Path,
    write: impl FnOnce() -> Result<T>,
) -> Result<(T, Option<String>)> {
    let was_running = process::running()?;
    let outcome = if was_running {
        process::close(path).and_then(|_| write())
    } else {
        write()
    };
    let launch = if was_running {
        process::launch(path)
    } else {
        Ok(())
    };
    let warning = launch
        .err()
        .map(|error| format!("Steam could not reopen: {error}. Open Steam manually."));
    match (outcome, warning) {
        (Ok(value), warning) => Ok((value, warning)),
        (Err(error), Some(warning)) => Err(error.context(warning)),
        (Err(error), None) => Err(error),
    }
}
