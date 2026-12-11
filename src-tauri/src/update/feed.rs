use super::{Scope, Update, Verification};
use anyhow::{anyhow, Result};
use reqwest::Url;
use serde::Deserialize;
use serde_json::{json, Value};
use std::{path::Path, time::Duration};
use winreg::{enums::*, RegKey};

const RELEASES: &str = "https://github.com/Kirkland-Pickles/Shammes/releases/";
const RELEASE_API: &str = "https://api.github.com/repos/Kirkland-Pickles/Shammes/releases/latest";
const INSTALL_KEY: &str = r"Software\549f8bdd-176e-556e-a89d-b773b7ce58c0";
#[derive(Deserialize)]
struct Release {
    tag_name: String,
    body: Option<String>,
    #[serde(default)]
    assets: Vec<Asset>,
}

#[derive(Deserialize)]
struct Asset {
    name: String,
    size: Option<u64>,
    digest: Option<String>,
}

fn version(tag: &str) -> Option<([u64; 3], bool)> {
    let tag = tag.strip_prefix('v').unwrap_or(tag);
    let (tag, prerelease) = match tag.split_once('-') {
        Some((tag, suffix)) => {
            if suffix.is_empty()
                || !suffix
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b".-".contains(&b))
            {
                return None;
            }
            (tag, true)
        }
        None => (tag, false),
    };
    let mut components = tag.split('.');
    let nums = [
        version_component(components.next()?)?,
        version_component(components.next()?)?,
        version_component(components.next()?)?,
    ];
    components.next().is_none().then_some((nums, prerelease))
}

fn version_component(s: &str) -> Option<u64> {
    (!s.is_empty() && s.bytes().all(|b| b.is_ascii_digit())).then_some(())?;
    s.parse().ok()
}

pub(super) fn installed_scope(executable: &Path) -> Option<Scope> {
    let current = executable.parent()?.canonicalize().ok()?;
    for (hive, scope) in [
        (HKEY_CURRENT_USER, Scope::User),
        (HKEY_LOCAL_MACHINE, Scope::Machine),
    ] {
        let Ok(key) =
            RegKey::predef(hive).open_subkey_with_flags(INSTALL_KEY, KEY_READ | KEY_WOW64_64KEY)
        else {
            continue;
        };
        let Ok(directory) = key.get_value::<String, _>("InstallLocation") else {
            continue;
        };
        let directory = Path::new(directory.trim().trim_matches('"'));
        if directory.is_absolute()
            && directory.canonicalize().ok().is_some_and(|dir| {
                dir.to_string_lossy()
                    .eq_ignore_ascii_case(&current.to_string_lossy())
            })
        {
            return Some(scope);
        }
    }
    None
}

fn releases_link(segments: &[&str]) -> Result<Url> {
    let mut url = Url::parse(RELEASES)?;
    url.path_segments_mut()
        .map_err(|_| anyhow!("Invalid releases address."))?
        .pop_if_empty()
        .extend(segments.iter().copied());
    Ok(url)
}

pub(super) fn valid_digest(digest: &str) -> bool {
    digest.strip_prefix("sha256:").is_some_and(|hash| {
        hash.len() == 64
            && hash
                .bytes()
                .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
    })
}

fn available_update(
    release: Release,
    current_version: &str,
    packaged: bool,
    scope: Option<Scope>,
) -> Result<(Value, Option<Update>)> {
    let Some((latest, false)) = version(&release.tag_name) else {
        return Ok((Value::Null, None));
    };
    let Some((current, prerelease)) = version(current_version) else {
        return Ok((Value::Null, None));
    };
    if latest < current || (latest == current && !prerelease) {
        return Ok((Value::Null, None));
    }
    let [major, minor, patch] = latest;
    let version = format!("{major}.{minor}.{patch}");
    let tag = &release.tag_name;
    let installer_names = [
        format!("Shammes-windows-x64-{version}.exe"),
        format!("Shammes-windows-installer-{version}.exe"),
        format!("Shammes.Setup.{version}.exe"),
        format!("Shammes Setup {version}.exe"),
    ];
    let zip_names = [
        format!("Shammes-windows-x64-{version}.zip"),
        format!("Shammes-windows-portable-{version}.zip"),
    ];
    let update = if let Some(scope) = scope.filter(|_| packaged) {
        release
            .assets
            .iter()
            .find(|asset| installer_names.contains(&asset.name))
            .and_then(|asset| {
                let size = asset.size.filter(|size| *size > 0 && *size < (1 << 53))?;
                let digest = asset
                    .digest
                    .as_ref()
                    .filter(|digest| valid_digest(digest))?
                    .clone();
                let url = releases_link(&["download", tag, &asset.name]).ok()?;
                Some(Update {
                    verification: Verification {
                        size,
                        digest,
                        scope,
                    },
                    url,
                })
            })
    } else {
        None
    };
    let zip = if packaged && scope.is_none() {
        release
            .assets
            .iter()
            .find(|asset| zip_names.contains(&asset.name))
            .map(|asset| releases_link(&["download", tag, &asset.name]))
            .transpose()?
    } else {
        None
    };
    Ok((
        json!({
            "version": tag, "currentVersion": current_version, "notes": release.body.unwrap_or_default(),
            "canInstall": update.is_some(), "url": releases_link(&["tag", tag])?.as_str(),
            "zipUrl": zip.as_ref().map(Url::as_str),
        }),
        update,
    ))
}

pub(super) fn check(current_version: &str) -> Result<(Value, Option<Update>)> {
    let release: Release = reqwest::blocking::Client::builder()
        .https_only(true)
        .timeout(Duration::from_secs(10))
        .user_agent("Shammes")
        .build()?
        .get(RELEASE_API)
        .header(reqwest::header::ACCEPT, "application/vnd.github+json")
        .send()?
        .error_for_status()?
        .json()?;
    let packaged = !cfg!(debug_assertions);
    let scope = packaged
        .then(|| {
            std::env::current_exe()
                .ok()
                .and_then(|exe| installed_scope(&exe))
        })
        .flatten();
    available_update(release, current_version, packaged, scope)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn fixture() -> Result<Release> {
        Ok(serde_json::from_value(json!({
            "tag_name": "v1.10.0",
            "body": "Changes",
            "assets": [
                {"name": "Shammes Setup 1.10.0.exe", "size": 17, "digest": format!("sha256:{}", "a".repeat(64))},
                {"name": "Shammes-windows-portable-1.10.0.zip"},
            ],
        }))?)
    }

    #[test]
    fn distinguishes_registered_updates_from_portable_downloads() -> Result<()> {
        let (response, install) = available_update(fixture()?, "1.9.0", true, Some(Scope::User))?;
        assert!(response["canInstall"] == true);
        assert!(response["zipUrl"].is_null());
        assert!(install
            .unwrap()
            .url
            .as_str()
            .ends_with("/v1.10.0/Shammes%20Setup%201.10.0.exe"));
        let (response, install) = available_update(fixture()?, "1.10.0-rc.1", true, None)?;
        assert!(response["canInstall"] == false);
        assert!(install.is_none());
        assert!(response["zipUrl"]
            .as_str()
            .unwrap()
            .ends_with("/v1.10.0/Shammes-windows-portable-1.10.0.zip"));
        assert!(available_update(fixture()?, "1.10.0", true, None)?
            .0
            .is_null());
        Ok(())
    }
}
