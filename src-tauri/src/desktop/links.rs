mod folders;
mod replacement;

pub(super) use folders::{display_name, folders, notify, shortcut_files, Destination, Folder};
pub(super) use replacement::{permission_denied, Changed};

use super::{has_extension, path_key, string};
use anyhow::{anyhow, bail, ensure, Context, Result};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    ffi::OsStr,
    fs::{self, File, OpenOptions},
    io::{self, Read, Write},
    os::windows::{ffi::OsStrExt, fs::MetadataExt},
    path::Path,
    ptr,
};
use windows::{
    core::{Interface, PCWSTR},
    Win32::{
        Storage::FileSystem::FILE_ATTRIBUTE_REPARSE_POINT,
        System::Com::{
            CoCreateInstance, CoInitializeEx, CoUninitialize, IPersistFile, IPersistStream,
            CLSCTX_INPROC_SERVER, COINIT_APARTMENTTHREADED, STGM_READ, STREAM_SEEK_END,
            STREAM_SEEK_SET,
        },
        UI::Shell::{IShellLinkW, SHCreateMemStream, ShellLink},
    },
};

const MAX_LINK: u64 = 8 << 20;
const RUN_AS_ADMIN: u32 = 0x2000;
const LINK_CLSID: &[u8] = b"\x01\x14\x02\0\0\0\0\0\xc0\0\0\0\0\0\0\x46";

pub(super) fn wide(value: impl AsRef<OsStr>) -> Result<Vec<u16>> {
    let mut wide: Vec<_> = value.as_ref().encode_wide().collect();
    ensure!(
        !wide.contains(&0),
        "Path or shortcut text contains an invalid character."
    );
    wide.push(0);
    Ok(wide)
}

pub(super) struct Com;

impl Com {
    pub(super) fn new() -> Result<Self> {
        unsafe { CoInitializeEx(None, COINIT_APARTMENTTHREADED).ok()? };
        Ok(Self)
    }
}

impl Drop for Com {
    fn drop(&mut self) {
        unsafe { CoUninitialize() };
    }
}

fn flags(bytes: &[u8]) -> Result<u32> {
    ensure!(
        bytes.len() >= 76 && bytes[..4] == [76, 0, 0, 0] && &bytes[4..20] == LINK_CLSID,
        "Invalid Windows shortcut."
    );
    Ok(u32::from_le_bytes(bytes[20..24].try_into()?))
}

pub(super) fn signature(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}

fn read_bytes(file: &mut File) -> Result<Vec<u8>> {
    let mut bytes = Vec::new();
    file.take(MAX_LINK + 1).read_to_end(&mut bytes)?;
    ensure!(bytes.len() as u64 <= MAX_LINK, "The shortcut is too large.");
    Ok(bytes)
}

fn shell_link(file: Option<&Path>) -> Result<IShellLinkW> {
    let link: IShellLinkW = unsafe { CoCreateInstance(&ShellLink, None, CLSCTX_INPROC_SERVER)? };
    if let Some(file) = file {
        let persist: IPersistFile = link.cast()?;
        let path = wide(file)?;
        unsafe { persist.Load(PCWSTR(path.as_ptr()), STGM_READ)? };
    }
    Ok(link)
}

fn load_stream(bytes: &[u8]) -> Result<IShellLinkW> {
    let link = shell_link(None)?;
    let persist: IPersistStream = link.cast()?;
    let stream =
        unsafe { SHCreateMemStream(Some(bytes)) }.context("Could not open the shortcut data.")?;
    unsafe { persist.Load(&stream)? };
    Ok(link)
}

fn save_stream(link: &IShellLinkW) -> Result<Vec<u8>> {
    let persist: IPersistStream = link.cast()?;
    let stream = unsafe { SHCreateMemStream(None) }.context("Could not open the shortcut data.")?;
    let mut size = 0;
    unsafe {
        persist.Save(&stream, false)?;
        stream.Seek(0, STREAM_SEEK_END, Some(&mut size))?;
        stream.Seek(0, STREAM_SEEK_SET, None)?;
    }
    ensure!(size <= MAX_LINK, "The shortcut is too large.");
    let mut bytes = vec![0; size as usize];
    let mut read = 0;
    unsafe {
        stream
            .Read(bytes.as_mut_ptr().cast(), size as u32, Some(&mut read))
            .ok()?
    };
    ensure!(
        u64::from(read) == size,
        "Could not read the saved shortcut data."
    );
    Ok(bytes)
}

fn from_wide(buffer: &[u16]) -> String {
    String::from_utf16_lossy(buffer.split(|ch| *ch == 0).next().unwrap_or_default())
}

#[derive(Debug)]
pub(super) struct Link {
    pub(super) target: String,
    pub(super) cwd: String,
    pub(super) args: String,
    pub(super) admin: bool,
    pub(super) icon: String,
    pub(super) icon_index: i32,
    pub(super) signature: String,
}

pub(super) fn read(path: &Path) -> Result<Link> {
    let bytes = read_bytes(&mut File::open(path)?)?;
    flags(&bytes)?;
    details(&shell_link(Some(path))?, &bytes)
}

fn details(link: &IShellLinkW, bytes: &[u8]) -> Result<Link> {
    let flags = flags(bytes)?;
    let mut buffer = vec![0; 32_768];
    let (target, cwd, args, icon, icon_index) = unsafe {
        link.GetPath(&mut buffer, ptr::null_mut(), 0)?;
        let target = from_wide(&buffer);
        buffer.fill(0);
        link.GetWorkingDirectory(&mut buffer)?;
        let cwd = from_wide(&buffer);
        buffer.fill(0);
        link.GetArguments(&mut buffer)?;
        let args = from_wide(&buffer);
        buffer.fill(0);
        let mut icon_index = 0;
        link.GetIconLocation(&mut buffer, &mut icon_index)?;
        (target, cwd, args, from_wide(&buffer), icon_index)
    };
    Ok(Link {
        target,
        cwd,
        args,
        admin: flags & RUN_AS_ADMIN != 0,
        icon,
        icon_index,
        signature: signature(bytes),
    })
}

impl Link {
    pub(super) fn fields(&self, row: &mut Value) {
        row["exe"] = json!(self.target);
        row["cwd"] = json!(self.cwd);
        row["args"] = json!(self.args);
        row["admin"] = json!(self.admin);
        row["icon"] = json!(self.icon);
        row["iconIndex"] = json!(self.icon_index);
        row["signature"] = json!(self.signature);
    }
}

fn shortcut_name(name: &str) -> Result<String> {
    let mut clean = String::new();
    let mut chars = name.chars().peekable();
    while let Some(ch) = chars.next() {
        if ch == ':' {
            clean.push_str(" - ");
            while chars.peek().is_some_and(|ch| ch.is_whitespace()) {
                chars.next();
            }
        } else if "<>\"/\\|?*".contains(ch) || ch <= '\x1f' {
            clean.push('_');
        } else {
            clean.push(ch);
        }
    }
    let mut units = 0;
    let mut clean: String = clean
        .trim()
        .chars()
        .take_while(|ch| {
            units += ch.len_utf16();
            units <= 160
        })
        .collect();
    clean.truncate(clean.trim_end_matches([' ', '.']).len());
    ensure!(!clean.is_empty(), "Enter a shortcut name.");
    let stem = clean
        .split('.')
        .next()
        .unwrap_or_default()
        .to_ascii_lowercase();
    let device_number = stem
        .strip_prefix("com")
        .or_else(|| stem.strip_prefix("lpt"));
    if matches!(stem.as_str(), "con" | "prn" | "aux" | "nul")
        || device_number.is_some_and(|number| {
            matches!(
                number,
                "1" | "2" | "3" | "4" | "5" | "6" | "7" | "8" | "9" | "¹" | "²" | "³"
            )
        })
    {
        clean.insert(0, '_');
    }
    Ok(clean)
}

pub(super) fn write(row: &Value, folders: &[Folder], shared_only: bool) -> Result<Value> {
    let exe = Path::new(string(row, "exe"));
    ensure!(
        exe.is_absolute() && has_extension(exe, "exe") && exe.is_file(),
        "Choose an existing executable."
    );
    let original = row["shortcut"]
        .as_str()
        .filter(|s| !s.is_empty())
        .map(Path::new);
    let (before, link) = if let Some(original) = original {
        ensure!(
            original.is_absolute()
                && has_extension(original, "lnk")
                && folders
                    .iter()
                    .any(|folder| (!shared_only || folder.shared) && folder.contains(original)),
            "Shortcut is not on the Desktop or Start menu. Refresh and try again."
        );
        ensure!(
            fs::symlink_metadata(original)?.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT.0 == 0,
            "Shortcut is not on the Desktop or Start menu. Refresh and try again."
        );
        let bytes = read_bytes(&mut File::open(original)?)?;
        flags(&bytes)?;
        if signature(&bytes) != string(row, "signature") {
            return Err(Changed.into());
        }
        let link = load_stream(&bytes)?;
        (Some(details(&link, &bytes)?), link)
    } else {
        ensure!(
            !shared_only,
            "Only existing shared Desktop or Start-menu shortcuts can be updated."
        );
        (None, shell_link(None)?)
    };
    let kind = if row["destination"] == "start-menu" {
        Destination::Programs
    } else {
        Destination::Desktop
    };
    let folder = match original {
        Some(path) => folders
            .iter()
            .find(|folder| (!shared_only || folder.shared) && folder.contains(path)),
        None => folders
            .iter()
            .find(|folder| !folder.shared && folder.destination == kind),
    }
    .ok_or_else(|| anyhow!("The shortcut folder is unavailable."))?;
    let directory = original.and_then(Path::parent).unwrap_or(&folder.path);
    let name = shortcut_name(string(row, "display"))?;
    let mut destination = directory.join(format!("{name}.lnk"));
    for suffix in 2..=10_000 {
        if !destination.exists()
            || original.is_some_and(|path| path_key(path) == path_key(&destination))
        {
            break;
        }
        destination = directory.join(format!("{name} ({suffix}).lnk"));
    }
    let cwd = before
        .as_ref()
        .map(|link| link.cwd.as_str())
        .unwrap_or_else(|| {
            row["cwd"]
                .as_str()
                .filter(|cwd| Path::new(cwd).is_absolute() && Path::new(cwd).is_dir())
                .unwrap_or_else(|| exe.parent().and_then(Path::to_str).unwrap_or_default())
        });
    let args = string(row, "args");
    let icon = string(row, "icon");
    let icon_index = row["iconIndex"]
        .as_i64()
        .and_then(|i| i32::try_from(i).ok())
        .unwrap_or(0);
    let admin = row["admin"].as_bool().unwrap_or(false);
    let target_wide = wide(exe)?;
    let cwd_wide = wide(cwd)?;
    let args_wide = wide(args)?;
    let icon_wide = wide(icon)?;
    unsafe {
        if before
            .as_ref()
            .is_none_or(|before| before.target != string(row, "exe"))
        {
            link.SetPath(PCWSTR(target_wide.as_ptr()))?;
        }
        if before.is_none() {
            link.SetWorkingDirectory(PCWSTR(cwd_wide.as_ptr()))?;
        }
        if before.as_ref().is_none_or(|before| before.args != args) {
            link.SetArguments(PCWSTR(args_wide.as_ptr()))?;
        }
        if before
            .as_ref()
            .is_none_or(|before| before.icon != icon || before.icon_index != icon_index)
        {
            link.SetIconLocation(PCWSTR(icon_wide.as_ptr()), icon_index)?;
        }
    }
    let mut bytes = save_stream(&link)?;
    let flags = if admin {
        flags(&bytes)? | RUN_AS_ADMIN
    } else {
        flags(&bytes)? & !RUN_AS_ADMIN
    };
    bytes[20..24].copy_from_slice(&flags.to_le_bytes());
    let checked = details(&load_stream(&bytes)?, &bytes)?;
    ensure!(
        path_key(Path::new(&checked.target)) == path_key(exe)
            && checked.cwd == cwd
            && checked.args == args
            && checked.icon == icon
            && checked.icon_index == icon_index
            && checked.admin == admin,
        "Shortcut verification failed."
    );
    if let Some(original) = original {
        replacement::replace(
            original,
            &destination,
            folder,
            string(row, "signature"),
            &bytes,
        )?;
    } else {
        fs::create_dir_all(directory)?;
        if let Err(err) = (|| {
            let mut link = OpenOptions::new()
                .write(true)
                .create_new(true)
                .open(&destination)?;
            if let Err(err) = link.write_all(&bytes).and_then(|_| link.sync_all()) {
                drop(link);
                let _ = fs::remove_file(&destination);
                return Err(err);
            }
            Ok::<_, io::Error>(())
        })() {
            if err.kind() == io::ErrorKind::AlreadyExists {
                bail!("A shortcut with this name appeared while saving. Refresh and try again.");
            }
            return Err(err.into());
        }
    }
    let mut saved = row.clone();
    checked.fields(&mut saved);
    saved["shortcut"] = json!(destination);
    saved["id"] = json!(format!("link:{}", path_key(&destination)));
    saved["display"] = json!(display_name(&destination));
    Ok(saved)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn saves_and_edits_a_windows_shortcut_in_a_fixture_folder() -> Result<()> {
        let _com = Com::new()?;
        let temp = tempfile::tempdir()?;
        let root = temp.path();
        let folders = [Folder {
            path: root.into(),
            destination: Destination::Desktop,
            shared: false,
        }];
        let exe = root.join("Game 日本語.exe");
        fs::write(&exe, [])?;
        let row = json!({"exe": exe, "display": "Game: One", "args": "--profile \"two words\" & literal", "admin": true});
        let saved = write(&row, &folders, false)?;
        let link = Path::new(string(&saved, "shortcut"));
        let details = read(link)?;
        assert_eq!(details.args, "--profile \"two words\" & literal");
        assert_eq!(details.cwd, root.to_string_lossy());
        assert!(details.admin);
        let mut edit = saved.clone();
        edit["display"] = json!("GAME - ONE");
        edit["admin"] = json!(false);
        let renamed = write(&edit, &folders, false)?;
        let new_path = Path::new(string(&renamed, "shortcut"));
        assert_eq!(new_path.file_name().unwrap(), "GAME - ONE.lnk");
        assert!(!read(new_path)?.admin);
        let mut stale = renamed.clone();
        stale["signature"] = saved["signature"].clone();
        assert!(write(&stale, &folders, false).unwrap_err().is::<Changed>());
        Ok(())
    }
}
