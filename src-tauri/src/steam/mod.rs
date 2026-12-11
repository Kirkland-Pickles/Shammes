mod artwork;
mod install;
mod purge;
mod read;
#[cfg(test)]
mod tests;
mod transaction;
mod vdf;
mod write;

use install::installed;
pub use install::running;

use anyhow::{bail, ensure, Context, Result};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    fs,
    path::{Path, PathBuf},
};

use vdf::Object;

struct Account {
    root: PathBuf,
    user: String,
    scope: String,
    undo_dir: PathBuf,
    shortcuts: PathBuf,
    grid: PathBuf,
}

use crate::config::key as folder_key;

fn str_at<'a>(value: &'a Value, key: &str) -> &'a str {
    value[key].as_str().unwrap_or_default()
}

fn array_at<'a>(value: &'a Value, key: &str) -> &'a [Value] {
    value[key].as_array().map(Vec::as_slice).unwrap_or_default()
}

fn appid(value: &Value) -> Option<u32> {
    let number = value.as_i64().or_else(|| value.as_str()?.parse().ok())?;
    (number != 0 && number >= i32::MIN as i64 && number <= u32::MAX as i64).then_some(number as u32)
}

fn native_id(row: &Value) -> Option<u32> {
    let value = &row["steamAppid"];
    let number = value.as_u64().or_else(|| value.as_str()?.parse().ok())?;
    u32::try_from(number).ok().filter(|id| *id > 0)
}

fn quote(exe: &str) -> String {
    format!("\"{}\"", exe.trim_matches('"'))
}

pub fn shortcut_key(exe: &str, args: &str) -> String {
    let exe = folder_key(exe.trim().trim_matches('"'));
    let args = args.trim();
    if args.is_empty() {
        exe
    } else {
        format!("{exe}\n{args}")
    }
}

fn shortcut_id(exe: &str, name: &str) -> u32 {
    let mut checksum = crc32fast::Hasher::new();
    checksum.update(exe.as_bytes());
    checksum.update(name.as_bytes());
    checksum.finalize() | 0x80000000
}

fn managed(entry: &Object) -> bool {
    entry.has_tag("Shammes") || entry.has_tag("Lib Shammes")
}

fn entry_key(entry: &Object) -> String {
    shortcut_key(entry.text("Exe"), entry.text("LaunchOptions"))
}

fn unique(entries: &[Object], predicate: impl Fn(&Object) -> bool) -> Option<usize> {
    let mut matches = entries
        .iter()
        .enumerate()
        .filter(|(_, entry)| predicate(entry));
    let (first, _) = matches.next()?;
    matches.next().is_none().then_some(first)
}

fn by_id(entries: &[Object], id: u32) -> Option<usize> {
    unique(entries, |entry| entry.appid() as u32 == id)
}

fn find_row(entries: &[Object], row: &Value) -> Option<usize> {
    if !row["appid"].is_null() {
        return by_id(entries, appid(&row["appid"])?);
    }
    let exe = str_at(row, "exe");
    if exe.is_empty() {
        return None;
    }
    let key = shortcut_key(exe, str_at(row, "launchOptions"));
    unique(entries, |entry| entry_key(entry) == key)
}

impl Account {
    fn from_config(cfg: &Value, dir: &Path) -> Result<Self> {
        let root = install::normalize(str_at(cfg, "steam_path"));
        let user = str_at(cfg, "steam_user_id");
        ensure!(
            install::valid(&root) && install::user_valid(user),
            "Connect Steam and choose an account in Add games."
        );
        let scope = json!([folder_key(&root.to_string_lossy()), user]).to_string();
        let uid = root.join("userdata").join(user);
        ensure!(uid.is_dir(), "The selected Steam account is unavailable.");
        let config = uid.join("config");
        let undo_dir = dir
            .join("steam-undo")
            .join(format!("{user}-{:x}", Sha256::digest(scope.as_bytes())));
        let account = Self {
            root,
            user: user.into(),
            scope,
            undo_dir,
            shortcuts: config.join("shortcuts.vdf"),
            grid: config.join("grid"),
        };
        account.ensure_steam_path(&account.shortcuts)?;
        Ok(account)
    }

    fn ensure_steam_path(&self, path: &Path) -> Result<()> {
        let parent = path
            .ancestors()
            .find(|ancestor| ancestor.exists())
            .context("Steam path is unavailable")?;
        let actual = fs::canonicalize(parent)?;
        let root = fs::canonicalize(&self.root)?;
        let expected = root.join(parent.strip_prefix(&self.root)?);
        ensure!(
            actual
                .to_string_lossy()
                .eq_ignore_ascii_case(&expected.to_string_lossy()),
            "Steam path points outside its expected folder: {}",
            path.display()
        );
        Ok(())
    }

    fn ensure_art_path(&self, path: &Path) -> Result<()> {
        let parent = path.parent().context("Artwork path has no folder")?;
        if parent == self.grid {
            ensure!(
                artwork::is_grid_filename(
                    path.file_name()
                        .and_then(|name| name.to_str())
                        .unwrap_or_default()
                ),
                "Invalid Steam grid filename"
            );
        } else {
            let native = self.root.join("appcache/librarycache");
            ensure!(
                parent.parent() == Some(native.as_path())
                    && parent
                        .file_name()
                        .and_then(|name| name.to_str())
                        .and_then(|name| name.parse::<u32>().ok())
                        .is_some()
                    && artwork::hashed_icon(path).is_some(),
                "Artwork is outside this Steam account"
            );
        }
        self.ensure_steam_path(path)
    }

    fn row_matches(&self, row: &Value) -> bool {
        str_at(row, "steamAccount") == self.scope
    }

    fn entries(&self) -> Result<(Option<Vec<u8>>, Vec<Object>)> {
        let bytes = transaction::read(&self.shortcuts)?;
        let rows = vdf::entries(bytes.as_deref().unwrap_or_default())
            .context("Cannot read shortcuts.vdf")?;
        Ok((bytes, rows))
    }
}
pub fn query(method: &str, req: &Value, cfg: &Value, dir: &Path) -> Result<Value> {
    match method {
        "steamVerify" => {
            return Ok(json!(install::valid(&install::normalize(
                req.as_str().unwrap_or_default()
            ))))
        }
        "steamGames" => {
            return Ok(json!(installed(&install::normalize(str_at(
                cfg,
                "steam_path"
            )))))
        }
        "artOfficial" => return artwork::official(req, cfg, dir),
        _ => {}
    }
    let account = match Account::from_config(cfg, dir) {
        Ok(account) => account,
        Err(_) if method == "steamRead" => return Ok(json!([])),
        Err(_) if ["artCurrent", "artLogoPosition"].contains(&method) => return Ok(Value::Null),
        Err(error) => return Err(error),
    };
    match method {
        "steamRead" => read::entries(&account),
        "steamPrune" => read::prune(&account),
        "artCurrent" => artwork::current(&account, dir, req),
        "artLogoPosition" => artwork::logo_position(&account, req),
        _ => bail!("Unknown Steam query {method}"),
    }
}

pub fn handle(method: &str, args: &[Value], cfg: &mut Value, dir: &Path) -> Result<Value> {
    let req = args.first().unwrap_or(&Value::Null);
    if method == "steamDetect" {
        return Ok(read::detect(req, cfg));
    }
    let account = Account::from_config(cfg, dir)?;
    let writes = matches!(method, "artDownload" | "steamAdd" | "steamRemove")
        || (method == "steamPurge" && req["dryRun"] == false);
    let recovered_warning = if writes {
        transaction::recover(&account)?
    } else {
        None
    };
    let mut result = match method {
        "steamRemove" => write::remove_rows(&account, req)?,
        "steamPurge" => purge::run(&account, dir, req["dryRun"] != false)?,
        "steamAdd" => write::write_rows(&account, req, cfg, dir, true)?,
        "artDownload" => write::write_rows(&account, req, cfg, dir, false)?,
        _ => bail!(
            "Unknown Steam operation {method} for account {}",
            account.user
        ),
    };
    if let Some(warning) = recovered_warning {
        if result["warning"].is_null() {
            result["warning"] = json!(warning);
        }
    }
    Ok(result)
}
