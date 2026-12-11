use anyhow::{ensure, Result};
use serde_json::{json, Value};
use std::path::Path;
use windows::{
    core::{HSTRING, PCWSTR},
    Win32::UI::{Shell::ShellExecuteW, WindowsAndMessaging::SW_SHOWNORMAL},
};

pub fn handle(method: &str, input: &str) -> Result<Value> {
    if matches!(method, "shellOpen" | "openUrl") {
        if method == "shellOpen" {
            ensure!(Path::new(input).is_dir(), "Choose a folder.");
        } else {
            let url = reqwest::Url::parse(input)?;
            ensure!(
                url.scheme() == "https" && url.has_host(),
                "Choose an HTTPS URL."
            );
        }
        let result = unsafe {
            ShellExecuteW(
                None,
                PCWSTR::null(),
                &HSTRING::from(input),
                PCWSTR::null(),
                PCWSTR::null(),
                SW_SHOWNORMAL,
            )
        };
        ensure!(
            result.0 as usize > 32,
            "Windows could not open this location."
        );
        return Ok(json!(""));
    }
    let mut dialog = rfd::FileDialog::new();
    if !input.is_empty() {
        dialog = dialog.set_directory(input)
    }
    let path = match method {
        "foldersBrowse" => dialog
            .set_title("Add a folder containing your games")
            .pick_folder(),
        "filesPickExe" => dialog.add_filter("Executables", &["exe"]).pick_file(),
        "filesPickImage" => dialog
            .add_filter("Images", &["jpg", "jpeg", "png", "webp", "bmp"])
            .pick_file(),
        "desktopPickIcon" => dialog
            .add_filter(
                "Icons, images and programs",
                &["ico", "png", "jpg", "jpeg", "webp", "bmp", "exe", "dll"],
            )
            .pick_file(),
        "steamBrowse" => {
            let file = dialog
                .set_title("Point at steam.exe")
                .add_filter("Steam", &["exe"])
                .pick_file();
            if let Some(file) = file {
                if file
                    .file_name()
                    .is_some_and(|f| f.eq_ignore_ascii_case("steam.exe"))
                {
                    return Ok(json!({"path":file.parent()}));
                }
                return Ok(json!({"path":null,"error":"Choose steam.exe."}));
            }
            return Ok(json!({"path":null}));
        }
        _ => anyhow::bail!("Unknown dialog"),
    };
    Ok(json!(path))
}

pub fn alert(message: &str) {
    rfd::MessageDialog::new()
        .set_title("Shammes")
        .set_description(message)
        .set_level(rfd::MessageLevel::Warning)
        .show();
}
