use super::{has_extension, path_key, wide};
use anyhow::{ensure, Result};
use std::{
    ffi::OsString,
    fs, io,
    os::windows::{ffi::OsStringExt, fs::MetadataExt},
    path::{Path, PathBuf},
};
use windows::{
    core::GUID,
    Win32::{
        Storage::FileSystem::FILE_ATTRIBUTE_REPARSE_POINT,
        System::Com::CoTaskMemFree,
        UI::Shell::{
            FOLDERID_CommonPrograms, FOLDERID_Desktop, FOLDERID_Programs, FOLDERID_PublicDesktop,
            SHChangeNotify, SHGetKnownFolderPath, KF_FLAG_DONT_VERIFY, SHCNE_CREATE,
            SHCNE_RENAMEITEM, SHCNE_UPDATEDIR, SHCNE_UPDATEITEM, SHCNF_FLUSHNOWAIT, SHCNF_PATHW,
        },
    },
};

fn known_folder(id: &GUID) -> Result<PathBuf> {
    let path = unsafe { SHGetKnownFolderPath(id, KF_FLAG_DONT_VERIFY, None)? };
    let result = unsafe { PathBuf::from(OsString::from_wide(path.as_wide())) };
    unsafe { CoTaskMemFree(Some(path.0.cast())) };
    ensure!(
        result.is_absolute(),
        "Could not locate a Windows shortcut folder."
    );
    Ok(result)
}

#[derive(Clone, Copy, PartialEq, Eq, Hash)]
pub(in crate::desktop) enum Destination {
    Desktop,
    Programs,
}

impl Destination {
    pub(in crate::desktop) fn name(self) -> &'static str {
        match self {
            Self::Desktop => "desktop",
            Self::Programs => "start-menu",
        }
    }
}

pub(in crate::desktop) struct Folder {
    pub(in crate::desktop) path: PathBuf,
    pub(in crate::desktop) destination: Destination,
    pub(in crate::desktop) shared: bool,
}

fn in_programs(file: &Path, dir: &Path) -> bool {
    let file = path_key(file);
    let dir = path_key(dir);
    let Some(relative) = file
        .strip_prefix(&dir)
        .and_then(|suffix| suffix.strip_prefix('\\'))
    else {
        return false;
    };
    !relative.is_empty() && relative.split('\\').next() != Some("startup")
}

impl Folder {
    pub(in crate::desktop) fn contains(&self, file: &Path) -> bool {
        match self.destination {
            Destination::Desktop => file
                .parent()
                .is_some_and(|dir| path_key(dir) == path_key(&self.path)),
            Destination::Programs => in_programs(file, &self.path),
        }
    }
}

pub(in crate::desktop) fn folders() -> Result<Vec<Folder>> {
    let definitions = [
        (&FOLDERID_Desktop, Destination::Desktop, false),
        (&FOLDERID_PublicDesktop, Destination::Desktop, true),
        (&FOLDERID_Programs, Destination::Programs, false),
        (&FOLDERID_CommonPrograms, Destination::Programs, true),
    ];
    definitions
        .into_iter()
        .map(|(id, destination, shared)| {
            Ok(Folder {
                path: known_folder(id)?,
                destination,
                shared,
            })
        })
        .collect()
}

pub(in crate::desktop) fn shortcut_files(
    folder: &Folder,
    warnings: &mut Vec<String>,
) -> Vec<PathBuf> {
    let mut pending = vec![folder.path.clone()];
    let mut files = Vec::new();
    while let Some(dir) = pending.pop() {
        let list = match fs::read_dir(&dir) {
            Ok(list) => list,
            Err(err) if err.kind() == io::ErrorKind::NotFound => continue,
            Err(err) => {
                warnings.push(format!("{}: {err}", dir.display()));
                continue;
            }
        };
        for entry in list {
            let result = entry.and_then(|entry| Ok((entry.path(), entry.metadata()?)));
            match result {
                Ok((path, metadata))
                    if metadata.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT.0 == 0 =>
                {
                    if metadata.is_file() && has_extension(&path, "lnk") {
                        files.push(path);
                    } else if metadata.is_dir()
                        && folder.destination == Destination::Programs
                        && !path
                            .file_name()
                            .is_some_and(|name| name.eq_ignore_ascii_case("startup"))
                    {
                        pending.push(path);
                    }
                }
                Ok(_) => {}
                Err(err) => warnings.push(format!("{}: {err}", dir.display())),
            }
        }
    }
    files.sort_unstable();
    files
}

pub(in crate::desktop) fn display_name(path: &Path) -> String {
    path.file_stem()
        .unwrap_or_default()
        .to_string_lossy()
        .into_owned()
}

pub(in crate::desktop) fn notify(original: Option<&Path>, destination: &Path) {
    let Ok(dest) = wide(destination) else { return };
    let target = Some(dest.as_ptr().cast());
    let flags = SHCNF_PATHW | SHCNF_FLUSHNOWAIT;
    unsafe {
        if let Some(original) = original {
            if original != destination {
                if let Ok(source) = wide(original) {
                    SHChangeNotify(
                        SHCNE_RENAMEITEM,
                        flags,
                        Some(source.as_ptr().cast()),
                        target,
                    );
                }
            }
            SHChangeNotify(SHCNE_UPDATEITEM, flags, target, None);
        } else {
            SHChangeNotify(SHCNE_CREATE, flags, target, None);
        }
        if let Some(dir) = destination.parent().and_then(|path| wide(path).ok()) {
            SHChangeNotify(SHCNE_UPDATEDIR, flags, Some(dir.as_ptr().cast()), None);
        }
    }
}
