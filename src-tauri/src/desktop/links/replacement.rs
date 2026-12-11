use super::{read_bytes, signature, wide, Folder};
use anyhow::{ensure, Context, Result};
use std::{
    ffi::OsString,
    fs::{File, OpenOptions},
    io::{self, Seek, SeekFrom, Write},
    os::windows::{ffi::OsStringExt, fs::OpenOptionsExt, io::AsRawHandle},
    path::{Path, PathBuf},
    ptr,
};
use windows::Win32::{
    Foundation::{ERROR_ACCESS_DENIED, HANDLE},
    Storage::FileSystem::{
        FileRenameInfo, GetFileInformationByHandle, GetFinalPathNameByHandleW,
        SetFileInformationByHandle, BY_HANDLE_FILE_INFORMATION, DELETE,
        FILE_ATTRIBUTE_REPARSE_POINT, FILE_FLAG_OPEN_REPARSE_POINT, FILE_GENERIC_READ,
        FILE_GENERIC_WRITE, FILE_NAME_NORMALIZED, FILE_RENAME_INFO, FILE_SHARE_READ,
    },
};

#[derive(Debug)]
pub(in crate::desktop) struct Changed;

impl std::fmt::Display for Changed {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("Shortcut refreshed. Review changes and apply again.")
    }
}

impl std::error::Error for Changed {}

pub(in crate::desktop) fn permission_denied(err: &anyhow::Error) -> bool {
    err.downcast_ref::<io::Error>()
        .is_some_and(|err| err.kind() == io::ErrorKind::PermissionDenied)
        || err
            .downcast_ref::<windows::core::Error>()
            .is_some_and(|err| err.code() == ERROR_ACCESS_DENIED.to_hresult())
}

fn lock_original(path: &Path, rename: bool) -> io::Result<File> {
    let access = FILE_GENERIC_READ | FILE_GENERIC_WRITE;
    let access = if rename { access | DELETE } else { access };
    OpenOptions::new()
        .access_mode(access.0)
        .share_mode(FILE_SHARE_READ.0)
        .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT.0)
        .open(path)
}

fn handle(file: &File) -> HANDLE {
    HANDLE(file.as_raw_handle())
}

fn actual_path(file: &File) -> Result<PathBuf> {
    let mut path = vec![0; 32_768];
    let len = unsafe { GetFinalPathNameByHandleW(handle(file), &mut path, FILE_NAME_NORMALIZED) }
        as usize;
    if len == 0 || len >= path.len() {
        return Err(io::Error::last_os_error().into());
    }
    Ok(PathBuf::from(OsString::from_wide(&path[..len])))
}

fn rename_file(file: &File, path: &Path) -> Result<()> {
    let path = wide(path)?;
    let name_offset = std::mem::offset_of!(FILE_RENAME_INFO, FileName);
    let size = name_offset + path.len() * size_of::<u16>();
    // Include the trailing wide NUL and align the variable-length Win32 struct.
    let mut storage = vec![0u64; size.div_ceil(size_of::<u64>())];
    let info = storage.as_mut_ptr().cast::<FILE_RENAME_INFO>();
    unsafe {
        (*info).FileNameLength = ((path.len() - 1) * size_of::<u16>()) as u32;
        ptr::copy_nonoverlapping(
            path.as_ptr(),
            info.cast::<u8>().add(name_offset).cast(),
            path.len(),
        );
        SetFileInformationByHandle(handle(file), FileRenameInfo, info.cast(), size as u32)?;
    }
    Ok(())
}

fn write_contents(mut file: &File, bytes: &[u8]) -> io::Result<()> {
    file.seek(SeekFrom::Start(0))?;
    file.write_all(bytes)?;
    file.set_len(bytes.len() as u64)?;
    file.sync_all()
}

pub(super) fn replace(
    original: &Path,
    destination: &Path,
    folder: &Folder,
    expected: &str,
    bytes: &[u8],
) -> Result<()> {
    let rename = original.file_name() != destination.file_name();
    let mut file = lock_original(original, rename)?;
    let current_path = actual_path(&file)?;
    let mut info = BY_HANDLE_FILE_INFORMATION::default();
    unsafe { GetFileInformationByHandle(handle(&file), &mut info)? };
    ensure!(
        info.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT.0 == 0
            && (!folder.shared || info.nNumberOfLinks == 1)
            && folder.contains(&current_path),
        "Shortcut is not on the Desktop or Start menu. Refresh and try again."
    );
    let before = read_bytes(&mut file)?;
    if signature(&before) != expected {
        return Err(Changed.into());
    }
    let result = (|| {
        write_contents(&file, bytes)?;
        file.seek(SeekFrom::Start(0))?;
        ensure!(
            read_bytes(&mut file)? == bytes,
            "Shortcut verification failed."
        );
        if rename {
            let file_name = destination.file_name().context("Invalid shortcut name.")?;
            rename_file(&file, &current_path.with_file_name(file_name))?;
        }
        Ok(())
    })();
    if let Err(err) = result {
        write_contents(&file, &before).context("The original shortcut could not be restored.")?;
        return Err(err);
    }
    Ok(())
}
