use super::{links, string};
use anyhow::{bail, ensure, Context, Result};
use serde_json::{json, Value};
use std::{
    fs::{File, OpenOptions},
    io::{self, Read, Write},
    os::windows::{
        fs::OpenOptionsExt,
        io::{AsRawHandle, FromRawHandle, OwnedHandle},
    },
    path::Path,
    thread,
    time::{Duration, Instant},
};
use windows::{
    core::{w, PCWSTR},
    Win32::{
        Foundation::{ERROR_NO_DATA, ERROR_PIPE_CONNECTED, ERROR_PIPE_LISTENING, HANDLE},
        Storage::FileSystem::{
            FILE_FLAG_FIRST_PIPE_INSTANCE, PIPE_ACCESS_DUPLEX, SECURITY_IDENTIFICATION,
            SECURITY_SQOS_PRESENT,
        },
        System::{
            Com::CoCreateGuid,
            Pipes::{
                ConnectNamedPipe, CreateNamedPipeW, DisconnectNamedPipe,
                GetNamedPipeClientProcessId, GetNamedPipeServerProcessId, PeekNamedPipe,
                PIPE_NOWAIT, PIPE_REJECT_REMOTE_CLIENTS,
            },
            Threading::GetProcessId,
        },
        UI::{
            Shell::{
                ShellExecuteExW, SEE_MASK_FLAG_NO_UI, SEE_MASK_NOASYNC, SEE_MASK_NOCLOSEPROCESS,
                SHELLEXECUTEINFOW,
            },
            WindowsAndMessaging::SW_HIDE,
        },
    },
};

const PREFIX: &str = r"\\.\pipe\shammes-desktop-";
const LIMIT: usize = 64 << 10;
const INTERVAL: Duration = Duration::from_millis(25);

fn handle(file: &File) -> HANDLE {
    HANDLE(file.as_raw_handle())
}

fn write_frame(pipe: &mut File, message: &Value) -> Result<()> {
    let mut data = serde_json::to_vec(message)?;
    ensure!(data.len() < LIMIT, "Shortcut request is too large.");
    data.push(b'\n');
    pipe.write_all(&data)?;
    Ok(())
}

fn read_frame(pipe: &mut File, deadline: Instant) -> Result<Value> {
    let mut data = Vec::new();
    let mut chunk = [0; 4096];
    while Instant::now() < deadline {
        let mut available = 0;
        unsafe { PeekNamedPipe(handle(pipe), None, 0, None, Some(&mut available), None)? };
        if available == 0 {
            thread::sleep(INTERVAL);
            continue;
        }
        let length = chunk.len().min(available as usize);
        let read = pipe.read(&mut chunk[..length])?;
        ensure!(
            read > 0 && data.len() + read <= LIMIT,
            "Invalid shortcut helper response."
        );
        data.extend_from_slice(&chunk[..read]);
        if data.last() == Some(&b'\n') {
            return Ok(serde_json::from_slice(&data)?);
        }
    }
    bail!("Desktop permission request timed out.");
}

pub(super) fn elevate(row: &Value) -> Result<Value> {
    let nonce = unsafe { CoCreateGuid()? }.to_u128();
    let pipe = format!("{PREFIX}{}-{nonce:032x}", std::process::id());
    let pipe_wide = links::wide(&pipe)?;
    let server = unsafe {
        CreateNamedPipeW(
            PCWSTR(pipe_wide.as_ptr()),
            PIPE_ACCESS_DUPLEX | FILE_FLAG_FIRST_PIPE_INSTANCE,
            PIPE_NOWAIT | PIPE_REJECT_REMOTE_CLIENTS,
            1,
            LIMIT as u32,
            LIMIT as u32,
            0,
            None,
        )
    };
    if server.is_invalid() {
        return Err(io::Error::last_os_error().into());
    }
    let mut server = unsafe { File::from_raw_handle(server.0) };
    let args = links::wide(format!("--desktop-shortcut-helper {pipe}"))?;
    let exe = links::wide(std::env::current_exe()?)?;
    let mut launch = SHELLEXECUTEINFOW {
        cbSize: size_of::<SHELLEXECUTEINFOW>() as u32,
        fMask: SEE_MASK_NOASYNC | SEE_MASK_NOCLOSEPROCESS | SEE_MASK_FLAG_NO_UI,
        lpVerb: w!("runas"),
        lpFile: PCWSTR(exe.as_ptr()),
        lpParameters: PCWSTR(args.as_ptr()),
        nShow: SW_HIDE.0,
        ..Default::default()
    };
    unsafe { ShellExecuteExW(&mut launch) }
        .context("Desktop permission request was cancelled or denied.")?;
    ensure!(
        !launch.hProcess.is_invalid(),
        "Could not identify the shortcut helper."
    );
    let process = unsafe { OwnedHandle::from_raw_handle(launch.hProcess.0) };
    let expected = unsafe { GetProcessId(HANDLE(process.as_raw_handle())) };
    ensure!(expected != 0, "Could not identify the shortcut helper.");
    let deadline = Instant::now() + Duration::from_secs(30);
    loop {
        ensure!(
            Instant::now() < deadline,
            "Desktop permission request timed out."
        );
        match unsafe { ConnectNamedPipe(handle(&server), None) } {
            Ok(()) => {}
            Err(err) if err.code() == ERROR_PIPE_CONNECTED.to_hresult() => {}
            Err(err) if err.code() == ERROR_PIPE_LISTENING.to_hresult() => {
                thread::sleep(INTERVAL);
                continue;
            }
            Err(err) if err.code() == ERROR_NO_DATA.to_hresult() => {
                unsafe { DisconnectNamedPipe(handle(&server))? };
                thread::sleep(INTERVAL);
                continue;
            }
            Err(err) => return Err(err.into()),
        }
        let mut client = 0;
        if unsafe { GetNamedPipeClientProcessId(handle(&server), &mut client) }.is_ok()
            && client == expected
        {
            break;
        }
        unsafe { DisconnectNamedPipe(handle(&server))? };
        thread::sleep(INTERVAL);
    }
    let mut fields = serde_json::Map::new();
    for key in [
        "shortcut",
        "signature",
        "display",
        "exe",
        "args",
        "admin",
        "icon",
        "iconIndex",
        "destination",
    ] {
        if let Some(value) = row.get(key) {
            fields.insert(key.into(), value.clone());
        }
    }
    write_frame(&mut server, &Value::Object(fields))?;
    let reply = read_frame(&mut server, deadline)?;
    if reply["code"] == "DESKTOP_CHANGED" {
        return Err(links::Changed.into());
    }
    if let Some(error) = reply["error"].as_str() {
        bail!("{error}");
    }
    let fields = reply["row"]
        .as_object()
        .context("Invalid shortcut helper response.")?;
    let mut saved = row.clone();
    saved
        .as_object_mut()
        .context("Invalid shortcut request.")?
        .extend(fields.clone());
    Ok(saved)
}

pub fn run_shortcut_helper(pipe: &str) -> Result<()> {
    let (pid, nonce) = pipe
        .strip_prefix(PREFIX)
        .and_then(|spec| spec.split_once('-'))
        .context("Invalid shortcut helper request.")?;
    let pid = pid
        .parse::<u32>()
        .context("Invalid shortcut helper request.")?;
    ensure!(
        pid != 0 && nonce.len() == 32 && nonce.bytes().all(|b| b.is_ascii_hexdigit()),
        "Invalid shortcut helper request."
    );
    let mut pipe = OpenOptions::new()
        .read(true)
        .write(true)
        .security_qos_flags(SECURITY_SQOS_PRESENT.0 | SECURITY_IDENTIFICATION.0)
        .open(pipe)?;
    let mut server = 0;
    unsafe { GetNamedPipeServerProcessId(handle(&pipe), &mut server)? };
    ensure!(pid == server, "Invalid shortcut helper server.");
    let row = read_frame(&mut pipe, Instant::now() + Duration::from_secs(30))?;
    let result = (|| {
        let _com = links::Com::new()?;
        let folders = links::folders()?;
        let shortcut = Path::new(string(&row, "shortcut"));
        ensure!(
            shortcut.is_absolute()
                && folders
                    .iter()
                    .any(|folder| folder.shared && folder.contains(shortcut)),
            "Only existing shared Desktop or Start-menu shortcuts can be updated."
        );
        links::write(&row, &folders, true)
    })();
    let reply = match result {
        Ok(saved) => json!({"row": saved}),
        Err(err) => {
            json!({"error": err.to_string(), "code": err.is::<links::Changed>().then_some("DESKTOP_CHANGED")})
        }
    };
    write_frame(&mut pipe, &reply)
}
