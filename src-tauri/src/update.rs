mod feed;
mod handoff;

pub use handoff::{reclaim_finished_helpers, run_helper};

use anyhow::{anyhow, bail, ensure, Context, Result};
use reqwest::Url;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::{
    fs::OpenOptions,
    io::{Read, Write},
    sync::Mutex,
    time::Duration,
};
use tauri::Emitter;

const INSTALLER: &str = "Shammes-Update.exe";
const PREFIX: &str = "shammes-update-";
#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
enum Scope {
    User,
    Machine,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
struct Verification {
    digest: String,
    size: u64,
    scope: Scope,
}

#[derive(Clone, Eq, PartialEq)]
struct Update {
    verification: Verification,
    url: Url,
}

struct Staged {
    update: Update,
    directory: tempfile::TempDir,
}

#[derive(Default)]
struct State {
    pending: Option<Update>,
    staged: Option<Staged>,
    busy: bool,
}

static STATE: Mutex<State> = Mutex::new(State {
    pending: None,
    staged: None,
    busy: false,
});

fn state() -> Result<std::sync::MutexGuard<'static, State>> {
    STATE
        .lock()
        .map_err(|_| anyhow!("The update is unavailable."))
}

pub fn is_portable(exe: &std::path::Path) -> bool {
    !cfg!(debug_assertions) && feed::installed_scope(exe).is_none()
}

pub fn cleanup() {
    if let Ok(mut state) = STATE.lock() {
        drop(state.staged.take());
    }
}

pub fn handle(app: &tauri::AppHandle, method: &str) -> Result<Value> {
    match method {
        "checkUpdate" => Ok(check_update(app).unwrap_or(Value::Null)),
        "downloadUpdate" => {
            download_update(|percent| {
                let _ = app.emit("update-progress", percent);
            })?;
            Ok(Value::Null)
        }
        "installUpdate" => {
            install_update()?;
            app.exit(0);
            Ok(Value::Null)
        }
        _ => bail!("Unknown update operation."),
    }
}

fn check_update(app: &tauri::AppHandle) -> Result<Value> {
    let (response, pending) = feed::check(&app.package_info().version.to_string())?;
    let mut state = state()?;
    if !state.busy && state.pending != pending {
        state.pending = pending;
        drop(state.staged.take());
    }
    Ok(response)
}

fn verify_transfer(
    mut source: impl Read,
    mut target: impl Write,
    update: &Verification,
    mut report: impl FnMut(u32),
) -> Result<()> {
    ensure!(
        update.size > 0 && feed::valid_digest(&update.digest),
        "The update file could not be verified."
    );
    let mut hash = Sha256::new();
    let mut received = 0_u64;
    let mut last = 0;
    let mut chunk = [0; 64 << 10];
    loop {
        let count = source.read(&mut chunk)?;
        if count == 0 {
            break;
        }
        received += count as u64;
        ensure!(
            received <= update.size,
            "The update file is larger than expected."
        );
        hash.update(&chunk[..count]);
        target.write_all(&chunk[..count])?;
        let percent = ((u128::from(received) * 100) / u128::from(update.size)) as u32;
        if last != percent && percent < 100 {
            report(percent);
            last = percent;
        }
    }
    ensure!(
        received == update.size && format!("sha256:{:x}", hash.finalize()) == update.digest,
        "The update file could not be verified."
    );
    report(100);
    Ok(())
}

fn stage(update: Update, report: impl FnMut(u32)) -> Result<Staged> {
    let directory = tempfile::Builder::new().prefix(PREFIX).tempdir()?;
    let target = directory.path().join(INSTALLER);
    let source = reqwest::blocking::Client::builder()
        .https_only(true)
        .timeout(Duration::from_secs(300))
        .user_agent("Shammes")
        .build()?
        .get(update.url.clone())
        .send()?
        .error_for_status()?;
    let mut file = OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(target)?;
    verify_transfer(source, &mut file, &update.verification, report)?;
    file.sync_all()?;
    Ok(Staged { update, directory })
}

fn download_update(report: impl FnMut(u32)) -> Result<()> {
    let update = {
        let mut state = state()?;
        ensure!(!state.busy, "The update is unavailable.");
        let update = state
            .pending
            .clone()
            .context("The update is unavailable.")?;
        if state
            .staged
            .as_ref()
            .is_some_and(|staged| staged.update == update)
        {
            return Ok(());
        }
        state.busy = true;
        update
    };
    let result = stage(update, report);
    let mut state = state()?;
    state.busy = false;
    state.staged = Some(result?);
    Ok(())
}

fn install_update() -> Result<()> {
    let staged = {
        let mut state = state()?;
        ensure!(!state.busy, "The update is unavailable.");
        let staged = state.staged.take().context("The update is unavailable.")?;
        state.busy = true;
        staged
    };
    let result = handoff::launch_helper(&staged);
    if result.is_ok() {
        let _ = staged.directory.keep();
    } else {
        let mut state = state()?;
        state.busy = false;
        state.staged = Some(staged);
    }
    result
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io;

    #[test]
    fn reports_complete_only_after_digest_verification() -> Result<()> {
        let data = b"fixture update file";
        let digest = format!("sha256:{:x}", Sha256::digest(data));
        let mut update = Verification {
            digest,
            size: data.len() as u64,
            scope: Scope::User,
        };
        let mut output = Vec::new();
        let mut progress = Vec::new();
        verify_transfer(&data[..], &mut output, &update, |percent| {
            progress.push(percent)
        })?;
        assert_eq!(output, data);
        assert_eq!(progress.last(), Some(&100));
        update.digest = format!("sha256:{}", "a".repeat(64));
        progress.clear();
        assert!(
            verify_transfer(&data[..], io::sink(), &update, |percent| progress
                .push(percent))
            .is_err()
        );
        assert!(!progress.contains(&100));
        update.size -= 1;
        assert!(verify_transfer(&data[..], io::sink(), &update, |_| {})
            .unwrap_err()
            .to_string()
            .contains("larger than expected"));
        Ok(())
    }
}
