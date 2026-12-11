mod commit;
pub use commit::{commit, recover};

use super::Account;
use anyhow::{ensure, Context, Result};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    collections::{BTreeMap, BTreeSet},
    fs,
    io::{ErrorKind, Read, Write},
    path::{Path, PathBuf},
};

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Signature {
    size: u64,
    checksum: [u8; 32],
}

fn signature(bytes: &[u8]) -> Signature {
    Signature {
        size: bytes.len() as u64,
        checksum: Sha256::digest(bytes).into(),
    }
}

pub fn file_signature(path: &Path) -> Result<Option<Signature>> {
    open_optional(path)?
        .map(|file| copy_signed(file, std::io::sink()))
        .transpose()
}

fn copy_signed(mut source: impl Read, mut destination: impl Write) -> Result<Signature> {
    let mut checksum = Sha256::new();
    let mut size = 0;
    let mut buf = [0; 32768];
    loop {
        let len = source.read(&mut buf)?;
        if len == 0 {
            break;
        }
        size += len as u64;
        checksum.update(&buf[..len]);
        destination.write_all(&buf[..len])?;
    }
    Ok(Signature {
        size,
        checksum: checksum.finalize().into(),
    })
}

fn open_optional(path: &Path) -> Result<Option<fs::File>> {
    match fs::File::open(path) {
        Ok(file) => {
            ensure!(
                file.metadata()?.is_file(),
                "{} is not a file",
                path.display()
            );
            Ok(Some(file))
        }
        Err(error) if error.kind() == ErrorKind::NotFound => Ok(None),
        Err(error) => Err(error).with_context(|| format!("Could not read {}", path.display())),
    }
}

pub fn read(path: &Path) -> Result<Option<Vec<u8>>> {
    let Some(mut file) = open_optional(path)? else {
        return Ok(None);
    };
    let mut bytes = Vec::new();
    file.read_to_end(&mut bytes)?;
    Ok(Some(bytes))
}

pub fn atomic(path: &Path, bytes: &[u8]) -> Result<()> {
    atomic_with(path, |staged| Ok(staged.write_all(bytes)?))
}

fn atomic_with(path: &Path, write: impl FnOnce(&mut fs::File) -> Result<()>) -> Result<()> {
    let parent = path.parent().context("File has no parent directory")?;
    fs::create_dir_all(parent)?;
    let mut staged = tempfile::NamedTempFile::new_in(parent)?;
    write(staged.as_file_mut())?;
    staged.as_file().sync_all()?;
    staged
        .persist(path)
        .with_context(|| format!("Could not save {}", path.display()))?;
    Ok(())
}

fn remove(path: &Path) -> Result<()> {
    match fs::remove_file(path) {
        Ok(()) => Ok(()),
        Err(error) if error.kind() == ErrorKind::NotFound => Ok(()),
        Err(error) => Err(error).with_context(|| format!("Could not remove {}", path.display())),
    }
}

#[derive(Clone, Serialize, Deserialize)]
pub struct FileRecord {
    pub before: Option<PathBuf>,
    pub after: Option<Signature>,
}

#[derive(Clone, Serialize, Deserialize)]
pub struct FieldRecord {
    pub exe: String,
    pub name: String,
    pub args: String,
    pub before: String,
    pub after: String,
}

#[derive(Clone, Default, Serialize, Deserialize)]
pub struct Journal {
    pub scope: String,
    pub files: BTreeMap<PathBuf, FileRecord>,
    pub icons: BTreeMap<i32, FieldRecord>,
    #[serde(default)]
    pub handled_legacy: BTreeSet<PathBuf>,
}

impl Journal {
    pub fn load(account: &Account) -> Result<Self> {
        let Some(bytes) = read(&account.undo_dir.join("journal.json"))? else {
            return Ok(Self {
                scope: account.scope.clone(),
                ..Self::default()
            });
        };
        let journal: Self =
            serde_json::from_slice(&bytes).context("Could not read Steam undo history")?;
        ensure!(
            journal.scope == account.scope,
            "Steam undo history belongs to a different account"
        );
        Ok(journal)
    }
}

struct Prepared {
    file: tempfile::TempPath,
    signature: Signature,
}

struct Change {
    before: Option<Signature>,
    next: Option<Prepared>,
}

pub struct Batch {
    files: BTreeMap<PathBuf, Change>,
    original_vdf: Option<Vec<u8>>,
    parent: PathBuf,
    staging: Option<tempfile::TempDir>,
}

impl Batch {
    pub fn new(account: &Account) -> Self {
        Self {
            files: BTreeMap::new(),
            original_vdf: None,
            parent: account.undo_dir.clone(),
            staging: None,
        }
    }

    fn staging(&mut self) -> Result<&Path> {
        if self.staging.is_none() {
            fs::create_dir_all(&self.parent)?;
            self.staging = Some(
                tempfile::Builder::new()
                    .prefix("batch-")
                    .tempdir_in(&self.parent)?,
            );
        }
        Ok(self.staging.as_ref().unwrap().path())
    }

    fn prepare(
        &mut self,
        before: Option<Signature>,
        next: Option<Vec<u8>>,
    ) -> Result<Option<Change>> {
        let after = next.as_deref().map(signature);
        if before == after {
            return Ok(None);
        }
        let next = next
            .zip(after)
            .map(|(bytes, signature)| -> Result<_> {
                let mut file = tempfile::Builder::new()
                    .prefix("file-")
                    .tempfile_in(self.staging()?)?;
                file.write_all(&bytes)?;
                file.as_file().sync_all()?;
                Ok(Prepared {
                    file: file.into_temp_path(),
                    signature,
                })
            })
            .transpose()?;
        Ok(Some(Change { before, next }))
    }

    pub fn copy(&mut self, source: &Path, destination: PathBuf) -> Result<()> {
        let input = match self.files.get(source) {
            Some(change) => match &change.next {
                Some(prepared) => fs::File::open(&prepared.file)?,
                None => return Ok(()),
            },
            None => fs::File::open(source)?,
        };
        let before = match self.files.get(&destination) {
            Some(change) => change.before,
            None => file_signature(&destination)?,
        };
        self.copy_from(input, destination, before)
    }

    pub fn restore(
        &mut self,
        source: Option<&Path>,
        destination: PathBuf,
        expected: Option<Signature>,
    ) -> Result<()> {
        if let Some(source) = source {
            self.copy_from(fs::File::open(source)?, destination, expected)?;
        } else if expected.is_some() {
            self.files.insert(
                destination,
                Change {
                    before: expected,
                    next: None,
                },
            );
        }
        Ok(())
    }

    fn copy_from(
        &mut self,
        input: fs::File,
        destination: PathBuf,
        before: Option<Signature>,
    ) -> Result<()> {
        let mut file = tempfile::Builder::new()
            .prefix("file-")
            .tempfile_in(self.staging()?)?;
        let signature = copy_signed(input, file.as_file_mut())?;
        if before == Some(signature) {
            self.files.remove(&destination);
        } else {
            file.as_file().sync_all()?;
            let next = Some(Prepared {
                file: file.into_temp_path(),
                signature,
            });
            self.files.insert(destination, Change { before, next });
        }
        Ok(())
    }

    pub fn get(&self, path: &Path) -> Result<Option<Vec<u8>>> {
        if let Some(change) = self.files.get(path) {
            Ok(change
                .next
                .as_ref()
                .map(|prepared| fs::read(&prepared.file))
                .transpose()?)
        } else {
            read(path)
        }
    }

    pub fn exists(&self, path: &Path) -> bool {
        self.files
            .get(path)
            .map_or_else(|| path.is_file(), |change| change.next.is_some())
    }

    pub fn set(&mut self, path: PathBuf, next: Option<Vec<u8>>) -> Result<()> {
        self.extend(vec![(path, next)])
    }

    pub fn extend(&mut self, edits: Vec<(PathBuf, Option<Vec<u8>>)>) -> Result<()> {
        let mut changes = Vec::with_capacity(edits.len());
        for (path, next) in edits {
            let before = match self.files.get(&path) {
                Some(change) => change.before,
                None => file_signature(&path)?,
            };
            changes.push((path, self.prepare(before, next)?));
        }
        for (path, change) in changes {
            if let Some(change) = change {
                self.files.insert(path, change);
            } else {
                self.files.remove(&path);
            }
        }
        Ok(())
    }

    pub fn set_from(&mut self, path: PathBuf, before: Option<&[u8]>, next: Vec<u8>) -> Result<()> {
        if let Some(change) = self.prepare(before.map(signature), Some(next))? {
            self.files.insert(path, change);
        }
        self.original_vdf = before.map(<[u8]>::to_vec);
        Ok(())
    }

    pub fn remember(&self, account: &Account, journal: &mut Journal, dir: &Path) -> Result<()> {
        if self.files.is_empty() {
            return Ok(());
        }
        let legacy: BTreeMap<_, _> = super::purge::legacy(account, dir)
            .into_iter()
            .filter(|(path, _, _)| self.files.contains_key(path))
            .map(|(path, record, folder)| (path, (record, folder)))
            .collect();
        for (path, change) in &self.files {
            if path == &account.shortcuts {
                continue;
            }
            account.ensure_art_path(path)?;
            if let Some(record) = journal
                .files
                .get_mut(path)
                .filter(|record| record.after == change.before)
            {
                record.after = change.next.as_ref().map(|prepared| prepared.signature);
                continue;
            }
            let current = file_signature(path)?;
            ensure!(
                current == change.before,
                "Steam artwork changed while this batch was prepared. Try again."
            );
            let inherited =
                if !journal.files.contains_key(path) && !journal.handled_legacy.contains(path) {
                    legacy.get(path).and_then(|(record, folder)| {
                        super::purge::legacy_original(path, record, folder)
                            .ok()
                            .flatten()
                    })
                } else {
                    None
                };
            if inherited.is_some() {
                journal.handled_legacy.insert(path.clone());
            }
            let before =
                if let Some(source) = inherited.unwrap_or_else(|| current.map(|_| path.clone())) {
                    let folder = account.undo_dir.join("artwork");
                    fs::create_dir_all(&folder)?;
                    let mut saved = tempfile::Builder::new()
                        .prefix("original-")
                        .suffix(".bak")
                        .tempfile_in(folder)?;
                    let copied = copy_signed(fs::File::open(&source)?, saved.as_file_mut())?;
                    if &source == path {
                        ensure!(
                            Some(copied) == change.before,
                            "Steam artwork changed while this batch was prepared. Try again."
                        );
                    }
                    saved.as_file().sync_all()?;
                    Some(saved.keep()?.1)
                } else {
                    None
                };
            journal.files.insert(
                path.clone(),
                FileRecord {
                    before,
                    after: change.next.as_ref().map(|prepared| prepared.signature),
                },
            );
        }
        Ok(())
    }
}
