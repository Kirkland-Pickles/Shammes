use super::*;
use crate::steam::{install, read::invalidate_cache, vdf};

#[derive(Serialize, Deserialize)]
struct Step {
    path: PathBuf,
    before: Option<Signature>,
    after: Option<Signature>,
    staged: Option<String>,
}

#[derive(Serialize, Deserialize)]
struct Pending {
    scope: String,
    staging: String,
    steps: Vec<Step>,
}

impl Pending {
    fn stage(
        account: &Account,
        mut batch: Batch,
        journal: &Journal,
    ) -> Result<(Self, tempfile::TempDir)> {
        let journal_path = account.undo_dir.join("journal.json");
        let journal_next = serde_json::to_vec_pretty(journal)?;
        batch.set(journal_path.clone(), Some(journal_next))?;
        batch.staging()?;
        let staging = batch.staging.take().unwrap();
        // Artwork is installed before shortcuts refer to it. Undo history
        // becomes visible after every Steam file has reached its target state.
        let mut files: Vec<_> = batch.files.into_iter().collect();
        files.sort_by_key(|(path, _)| (path == &journal_path, path == &account.shortcuts));
        let steps = files
            .into_iter()
            .map(|(path, change)| {
                let after = change.next.as_ref().map(|prepared| prepared.signature);
                let staged = change
                    .next
                    .map(|prepared| {
                        let path = prepared.file.keep()?;
                        Ok::<_, anyhow::Error>(
                            path.file_name().unwrap().to_string_lossy().into_owned(),
                        )
                    })
                    .transpose()?;
                Ok(Step {
                    path,
                    before: change.before,
                    after,
                    staged,
                })
            })
            .collect::<Result<_>>()?;
        Ok((
            Self {
                scope: account.scope.clone(),
                staging: staging
                    .path()
                    .file_name()
                    .unwrap()
                    .to_string_lossy()
                    .into_owned(),
                steps,
            },
            staging,
        ))
    }

    fn rebase_vdf(&mut self, account: &Account, original: &mut Option<Vec<u8>>) -> Result<()> {
        let Some(step) = self
            .steps
            .iter_mut()
            .find(|step| step.path == account.shortcuts)
        else {
            return Ok(());
        };
        let live = read(&step.path)?;
        if live.as_deref().map(signature) == step.before {
            return Ok(());
        }
        let staged = account
            .undo_dir
            .join(&self.staging)
            .join(step.staged.as_deref().context("Missing staged shortcuts")?);
        let next = vdf::rebase(
            original.as_deref().unwrap_or_default(),
            &fs::read(&staged)?,
            live.as_deref().unwrap_or_default(),
        )?;
        atomic(&staged, &next)?;
        step.before = live.as_deref().map(signature);
        step.after = Some(signature(&next));
        *original = live;
        Ok(())
    }

    fn verify(&self, account: &Account, recovering: bool, check_staged: bool) -> Result<()> {
        ensure!(
            self.scope == account.scope,
            "Pending Steam batch belongs to a different account"
        );
        let staging = Path::new(&self.staging);
        ensure!(
            self.staging.starts_with("batch-") && staging.components().count() == 1,
            "Invalid Steam batch"
        );
        for step in &self.steps {
            if step.path != account.shortcuts && step.path != account.undo_dir.join("journal.json")
            {
                account.ensure_art_path(&step.path)?;
            }
            if let Some(name) = &step.staged {
                ensure!(
                    !name.is_empty()
                        && (name.bytes().all(|b| b.is_ascii_digit())
                            || name
                                .strip_prefix("file-")
                                .is_some_and(|suffix| !suffix.is_empty()
                                    && suffix.bytes().all(|b| b.is_ascii_alphanumeric()))),
                    "Invalid staged Steam file"
                );
                if check_staged {
                    let file = account.undo_dir.join(staging).join(name);
                    ensure!(
                        step.after.is_some() && file_signature(&file)? == step.after,
                        "A staged Steam file is missing or damaged"
                    );
                }
            }
            let current = file_signature(&step.path)?;
            ensure!(
                current == step.before || (recovering && current == step.after),
                "{} changed while the Steam batch was prepared. Try again.",
                step.path.display()
            );
        }
        Ok(())
    }

    fn apply(&self, account: &Account) -> Result<()> {
        let staging = account.undo_dir.join(&self.staging);
        for step in &self.steps {
            let current = file_signature(&step.path)?;
            if current == step.after {
                continue;
            }
            ensure!(
                current == step.before,
                "{} changed while the Steam batch was being written.",
                step.path.display()
            );
            if let Some(name) = &step.staged {
                let source = fs::File::open(staging.join(name))?;
                atomic_with(&step.path, |target| {
                    ensure!(
                        Some(copy_signed(source, target)?) == step.after,
                        "A staged Steam file is damaged"
                    );
                    Ok(())
                })?;
            } else {
                remove(&step.path)?;
            }
        }
        remove(&account.undo_dir.join("pending.json"))?;
        invalidate_cache();
        let _ = fs::remove_dir_all(staging);
        Ok(())
    }
}

pub fn recover(account: &Account) -> Result<Option<String>> {
    let Some(bytes) = read(&account.undo_dir.join("pending.json"))? else {
        return Ok(None);
    };
    let pending: Pending =
        serde_json::from_slice(&bytes).context("Could not read the interrupted Steam batch")?;
    pending.verify(account, true, true)?;
    Ok(install::while_closed(&account.root, || {
        pending.verify(account, true, false)?;
        pending.apply(account)
    })?
    .1)
}

pub fn commit(
    account: &Account,
    mut batch: Batch,
    journal: &Journal,
) -> Result<(Option<String>, Option<String>)> {
    if batch.files.is_empty() {
        return Ok((None, None));
    }
    let mut original = batch.original_vdf.take();
    let (mut pending, staging) = Pending::stage(account, batch, journal)?;
    pending.rebase_vdf(account, &mut original)?;
    pending.verify(account, false, true)?;
    install::while_closed(&account.root, || {
        pending.rebase_vdf(account, &mut original)?;
        pending.verify(account, false, false)?;
        let mut backup = None;
        if pending
            .steps
            .iter()
            .any(|step| step.path == account.shortcuts && step.before.is_some())
        {
            let parent = account
                .shortcuts
                .parent()
                .context("Steam shortcuts path has no parent")?;
            let mut saved = tempfile::Builder::new()
                .prefix("shortcuts.vdf.bak.")
                .tempfile_in(parent)
                .context("Cannot back up shortcuts.vdf")?;
            std::io::copy(&mut fs::File::open(&account.shortcuts)?, &mut saved)?;
            saved.as_file().sync_all()?;
            backup = Some(
                saved
                    .keep()?
                    .1
                    .file_name()
                    .unwrap()
                    .to_string_lossy()
                    .into_owned(),
            );
        }
        // From this point on the staged batch remains available after a crash.
        let pending_path = account.undo_dir.join("pending.json");
        ensure!(
            !pending_path.exists(),
            "An interrupted Steam batch must be completed first"
        );
        atomic(&pending_path, &serde_json::to_vec(&pending)?)?;
        let _ = staging.keep();
        pending.apply(account)?;
        Ok(backup)
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn resumes_after_an_artwork_write_without_overwriting_external_edits() -> Result<()> {
        let root = tempfile::tempdir()?;
        let steam = root.path().join("Steam");
        let config_dir = root.path().join("AppData/Shammes");
        fs::create_dir_all(steam.join("userdata/1/config/grid"))?;
        fs::create_dir_all(&config_dir)?;
        fs::write(steam.join("steam.exe"), [])?;
        let config = json!({"steam_path": steam, "steam_user_id": "1"});
        let account = Account::from_config(&config, &config_dir)?;
        let cover = account.grid.join("42p.png");
        let logo = account.grid.join("42_logo.png");
        let picked_logo = root.path().join("picked_logo.png");
        fs::write(&logo, b"previous")?;
        fs::write(&picked_logo, b"prepared logo")?;
        let mut batch = Batch::new(&account);
        batch.set(cover.clone(), Some(b"prepared cover".to_vec()))?;
        batch.copy(&picked_logo, logo.clone())?;
        assert!(!cover.exists());
        assert_eq!(fs::read(&logo)?, b"previous");
        fs::remove_file(picked_logo)?;
        let mut journal = Journal::load(&account)?;
        batch.remember(&account, &mut journal, &config_dir)?;
        let (pending, _staging) = Pending::stage(&account, batch, &journal)?;
        pending.verify(&account, false, true)?;
        // Simulate a process exit after the first file was atomically installed.
        fs::write(&cover, b"prepared cover")?;
        fs::write(&logo, b"external")?;
        assert!(pending.verify(&account, true, true).is_err());
        fs::write(&logo, b"previous")?;
        pending.verify(&account, true, true)?;
        pending.apply(&account)?;
        assert_eq!(fs::read(&logo)?, b"prepared logo");
        let record = &Journal::load(&account)?.files[&logo];
        assert_eq!(fs::read(record.before.as_ref().unwrap())?, b"previous");
        Ok(())
    }
}
