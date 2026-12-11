use super::{
    feed::installed_scope, verify_transfer, Scope, Staged, Verification, INSTALLER, PREFIX,
};
use anyhow::{bail, ensure, Context, Result};
use serde_json::{json, Value};
use std::{
    ffi::OsString,
    fs::{self, OpenOptions},
    io::{self, BufRead, BufReader, Read, Write},
    os::windows::{
        ffi::{OsStrExt, OsStringExt},
        fs::{MetadataExt, OpenOptionsExt},
        io::{AsRawHandle, FromRawHandle, OwnedHandle},
        process::CommandExt,
    },
    path::{Path, PathBuf},
    process::{Command, Stdio},
    sync::mpsc,
    thread,
    time::{Duration, Instant},
};
use windows::{
    core::{w, PCWSTR, PWSTR},
    Win32::{
        Foundation::{HANDLE, WAIT_OBJECT_0},
        Storage::FileSystem::{
            FILE_ATTRIBUTE_REPARSE_POINT, FILE_FLAG_BACKUP_SEMANTICS, FILE_FLAG_OPEN_REPARSE_POINT,
            FILE_SHARE_READ, FILE_SHARE_WRITE,
        },
        System::Threading::{
            GetExitCodeProcess, OpenProcess, QueryFullProcessImageNameW, WaitForSingleObject,
            CREATE_NO_WINDOW, PROCESS_ACCESS_RIGHTS, PROCESS_QUERY_LIMITED_INFORMATION,
        },
        UI::{
            Shell::{
                ShellExecuteExW, SEE_MASK_NOASYNC, SEE_MASK_NOCLOSEPROCESS, SHELLEXECUTEINFOW,
            },
            WindowsAndMessaging::{MessageBoxW, MB_ICONERROR, MB_OK, SW_HIDE},
        },
    },
};

const HELPER: &str = "Shammes-Update-Helper.exe";
const SYNCHRONIZE: PROCESS_ACCESS_RIGHTS = PROCESS_ACCESS_RIGHTS(0x0010_0000);

impl Scope {
    fn flag(self) -> &'static str {
        match self {
            Self::User => "/currentuser",
            Self::Machine => "/allusers",
        }
    }
}

pub fn reclaim_finished_helpers() {
    let Ok(entries) = fs::read_dir(std::env::temp_dir()) else {
        return;
    };
    let mut directories: Vec<_> = entries
        .filter_map(Result::ok)
        .filter_map(|entry| {
            let name = entry.file_name();
            if !name.to_str()?.starts_with(PREFIX) {
                return None;
            }
            let meta = entry.metadata().ok()?;
            let path = entry.path();
            let helper = fs::symlink_metadata(path.join(HELPER)).ok()?;
            (meta.is_dir()
                && meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT.0 == 0
                && helper.is_file()
                && helper.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT.0 == 0)
                .then_some(path)
        })
        .collect();
    if directories.is_empty() {
        return;
    }
    // The installer can reopen Shammes before the runner has exited. Windows
    // releases its executable after process exit, so retry briefly.
    thread::spawn(move || {
        let deadline = Instant::now() + Duration::from_secs(30);
        while !directories.is_empty() && Instant::now() < deadline {
            directories.retain(|dir| {
                if !fs::symlink_metadata(dir.join(INSTALLER))
                    .is_err_and(|err| err.kind() == io::ErrorKind::NotFound)
                {
                    return true;
                }
                match fs::remove_file(dir.join(HELPER)) {
                    Ok(()) => {
                        let _ = fs::remove_dir(dir);
                        false
                    }
                    Err(err) => err.kind() != io::ErrorKind::NotFound,
                }
            });
            if !directories.is_empty() {
                thread::sleep(Duration::from_millis(500));
            }
        }
    });
}

pub(super) fn launch_helper(staged: &Staged) -> Result<()> {
    let exe = std::env::current_exe()?;
    ensure!(
        installed_scope(&exe) == Some(staged.update.verification.scope),
        "This copy of Shammes is no longer a registered installation."
    );
    let helper = staged.directory.path().join(HELPER);
    fs::copy(exe, &helper)?;
    let mut child = Command::new(&helper)
        .arg("--update-helper")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .creation_flags(CREATE_NO_WINDOW.0)
        .spawn()?;
    let mut request = child
        .stdin
        .take()
        .context("Could not contact the update helper.")?;
    serde_json::to_writer(&mut request, &staged.update.verification)?;
    drop(request);
    let response = child
        .stdout
        .take()
        .context("Could not contact the update helper.")?;
    let (tx, rx) = mpsc::sync_channel(1);
    thread::spawn(move || {
        let mut line = String::new();
        let result = BufReader::new(response)
            .take(4096)
            .read_line(&mut line)
            .map(|_| line);
        let _ = tx.send(result);
    });
    let line = rx
        .recv_timeout(Duration::from_secs(30))
        .context("The update helper did not respond.")??;
    let message: Value =
        serde_json::from_str(&line).context("The update helper failed to start.")?;
    if let Some(error) = message["error"].as_str() {
        bail!("{error}");
    }
    ensure!(
        message["ready"] == true,
        "The update helper failed to start."
    );
    Ok(())
}

fn owned(handle: HANDLE) -> OwnedHandle {
    unsafe { OwnedHandle::from_raw_handle(handle.0) }
}

fn raw(handle: &OwnedHandle) -> HANDLE {
    HANDLE(handle.as_raw_handle())
}

fn wide_path(path: &Path) -> Vec<u16> {
    path.as_os_str().encode_wide().chain([0]).collect()
}

fn process_path(process: &OwnedHandle) -> Result<PathBuf> {
    let mut path = vec![0; 32_768];
    let mut size = path.len() as u32;
    unsafe {
        QueryFullProcessImageNameW(
            raw(process),
            Default::default(),
            PWSTR(path.as_mut_ptr()),
            &mut size,
        )?;
    }
    Ok(PathBuf::from(OsString::from_wide(&path[..size as usize])))
}

fn parent_process() -> Result<(OwnedHandle, Scope)> {
    let own = std::process::id();
    let parent = crate::process::processes()?
        .into_iter()
        .find(|entry| entry.th32ProcessID == own)
        .context("Could not identify the app that requested the update.")?
        .th32ParentProcessID;
    let process = owned(unsafe {
        OpenProcess(
            PROCESS_QUERY_LIMITED_INFORMATION | SYNCHRONIZE,
            false,
            parent,
        )?
    });
    let exe = process_path(&process)?;
    ensure!(
        exe.file_name()
            .is_some_and(|name| name.eq_ignore_ascii_case("Shammes.exe")),
        "Invalid update parent."
    );
    let scope = installed_scope(&exe)
        .context("The update must be launched from a registered Shammes installation.")?;
    Ok((process, scope))
}

fn run_installer(installer: &Path, scope: Scope) -> Result<()> {
    let file = wide_path(installer);
    let args: Vec<u16> = format!("/S --updated --force-run {}", scope.flag())
        .encode_utf16()
        .chain([0])
        .collect();
    let mut launch = SHELLEXECUTEINFOW {
        cbSize: size_of::<SHELLEXECUTEINFOW>() as u32,
        fMask: SEE_MASK_NOASYNC | SEE_MASK_NOCLOSEPROCESS,
        lpFile: PCWSTR(file.as_ptr()),
        lpParameters: PCWSTR(args.as_ptr()),
        nShow: SW_HIDE.0,
        ..Default::default()
    };
    unsafe { ShellExecuteExW(&mut launch) }.context("Could not launch the installer.")?;
    ensure!(
        !launch.hProcess.is_invalid(),
        "Could not start the installer."
    );
    let installer = owned(launch.hProcess);
    ensure!(
        unsafe { WaitForSingleObject(raw(&installer), u32::MAX) } == WAIT_OBJECT_0,
        "The installer could not finish the update."
    );
    let mut code = 1;
    unsafe { GetExitCodeProcess(raw(&installer), &mut code)? };
    ensure!(code == 0, "The installer could not finish the update.");
    Ok(())
}

fn reply(message: Value) -> Result<()> {
    let stdout = io::stdout();
    let mut stdout = stdout.lock();
    serde_json::to_writer(&mut stdout, &message)?;
    stdout.write_all(b"\n")?;
    stdout.flush()?;
    Ok(())
}

fn helper_directory() -> Result<PathBuf> {
    let exe = std::env::current_exe()?;
    let location = exe.canonicalize()?;
    let parent = location.parent().and_then(Path::parent);
    ensure!(
        exe.file_name()
            .is_some_and(|name| name.eq_ignore_ascii_case(HELPER))
            && exe
                .parent()
                .and_then(Path::file_name)
                .and_then(|s| s.to_str())
                .is_some_and(|s| s.starts_with(PREFIX))
            && parent == Some(std::env::temp_dir().canonicalize()?.as_path()),
        "Invalid update helper location."
    );
    Ok(exe.parent().unwrap().to_owned())
}

pub fn run_helper() -> Result<()> {
    let prepare = (|| {
        let directory = helper_directory()?;
        // Keep the staging directory and installer names stable across the
        // verification-to-launch interval.
        let directory_handle = OpenOptions::new()
            .read(true)
            .share_mode((FILE_SHARE_READ | FILE_SHARE_WRITE).0)
            .custom_flags((FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT).0)
            .open(&directory)?;
        ensure!(
            directory_handle.metadata()?.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT.0 == 0,
            "Invalid update staging directory."
        );
        let (parent, scope) = parent_process()?;
        let mut data = Vec::new();
        io::stdin().take(4097).read_to_end(&mut data)?;
        ensure!(data.len() <= 4096, "Invalid update request.");
        let request: Verification = serde_json::from_slice(&data)?;
        ensure!(
            request.scope == scope,
            "The installation scope changed before the update."
        );
        let installer = directory.join(INSTALLER);
        let mut file = OpenOptions::new()
            .read(true)
            .share_mode(FILE_SHARE_READ.0)
            .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT.0)
            .open(&installer)?;
        ensure!(
            file.metadata()?.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT.0 == 0,
            "Invalid update installer location."
        );
        verify_transfer(&mut file, io::sink(), &request, |_| {})?;
        Ok::<_, anyhow::Error>((parent, scope, installer, file, directory_handle))
    })();
    let (parent, scope, installer, file, directory_handle) = match prepare {
        Ok(result) => result,
        Err(err) => {
            return reply(json!({"error": err.to_string()})).map_err(|_| err);
        }
    };
    reply(json!({"ready": true}))?;
    let result = (|| {
        ensure!(
            unsafe { WaitForSingleObject(raw(&parent), 30_000) } == WAIT_OBJECT_0,
            "Close all Shammes windows before updating."
        );
        let deadline = Instant::now() + Duration::from_secs(15);
        while crate::process::running("Shammes.exe")? {
            ensure!(
                Instant::now() < deadline,
                "Close all Shammes windows before updating."
            );
            thread::sleep(Duration::from_millis(500));
        }
        run_installer(&installer, scope)
    })();
    drop(file);
    let _ = fs::remove_file(installer);
    drop(directory_handle);
    if let Err(err) = &result {
        let message: Vec<u16> = err.to_string().encode_utf16().chain([0]).collect();
        unsafe {
            MessageBoxW(
                None,
                PCWSTR(message.as_ptr()),
                w!("Shammes update"),
                MB_OK | MB_ICONERROR,
            )
        };
    }
    Ok(())
}
