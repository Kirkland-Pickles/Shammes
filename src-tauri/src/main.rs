#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]
mod art;
mod config;
mod desktop;
mod images;
mod libraries;
mod process;
mod scanner;
mod shell;
mod steam;
mod update;
mod wallpaper;

use anyhow::{ensure, Context, Result};
use config::Settings;
use serde_json::{json, Value};
use std::sync::Mutex;
use tauri::{AppHandle, Emitter, Manager};

#[derive(Default)]
struct Writes(Mutex<()>);

#[tauri::command]
async fn request(app: AppHandle, method: String, args: Vec<Value>) -> Result<Value, String> {
    tauri::async_runtime::spawn_blocking(move || dispatch(&app, &method, &args))
        .await
        .map_err(|e| e.to_string())?
        .map_err(|e| format!("{e:#}"))
}

fn dispatch(app: &AppHandle, method: &str, args: &[Value]) -> Result<Value> {
    let settings = app.state::<Settings>();
    let dir = &settings.dir;
    let first = args.first().unwrap_or(&Value::Null);
    let input = first.as_str().unwrap_or_default();
    let writes = app.state::<Writes>();
    let _guard = if matches!(
        method,
        "steamAdd"
            | "steamRemove"
            | "artDownload"
            | "steamPurge"
            | "desktopApply"
            | "appWipeData"
            | "installUpdate"
    ) {
        Some(
            writes
                .0
                .try_lock()
                .map_err(|_| anyhow::anyhow!("Wait for your changes to finish."))?,
        )
    } else {
        None
    };

    match method {
        "appVersion" => return Ok(json!(app.package_info().version.to_string())),
        "cfgSet" => return settings.edit(|cfg| config::patch(cfg, first)),
        "steamDraftsSave" => return settings.edit(|cfg| config::drafts(cfg, first)),
        "steamAdd" | "steamRemove" | "steamPurge" | "artDownload" | "steamDetect" => {
            return settings.edit(|cfg| steam::handle(method, args, cfg, dir))
        }
        "desktopApply" => return settings.edit(|cfg| desktop::save(args, cfg)),
        "appWipeData" => {
            config::wipe(Some(dir))?;
            app.exit(0);
            return Ok(Value::Null);
        }
        "checkUpdate" | "downloadUpdate" | "installUpdate" => return update::handle(app, method),
        "foldersBrowse" | "filesPickExe" | "filesPickImage" | "desktopPickIcon" | "steamBrowse"
        | "openUrl" | "shellOpen" => return shell::handle(method, input),
        "wallpaperFeaturedGames" => return wallpaper::featured(),
        "searchWallpapers" => return wallpaper::search(args),
        "artWallpaperAvailable" => {
            let monitor = app.primary_monitor()?.context("Display unavailable")?;
            return Ok(json!({"width":monitor.size().width,"height":monitor.size().height}));
        }
        "coverCacheGet" | "coverCachePut" => {
            return app
                .state::<art::Covers>()
                .access(dir, first, method == "coverCachePut")
        }
        "findExecutables" => return Ok(scanner::find(first)),
        "keyValidate" => {
            let checked = art::handle(method, first, &Value::Null)?;
            return settings.edit(|cfg| {
                if cfg["api_key"] == *first {
                    cfg["api_key_check"] = checked.clone()
                }
                Ok(checked)
            });
        }
        _ => {}
    }
    let cfg = settings.snapshot()?;
    match method {
        "cfgGet" => Ok((*cfg).clone()),
        "scanStart" => {
            app.state::<scanner::ScanCache>()
                .scan(first, &cfg, |current, total, label| {
                    let _ = app.emit(
                        "job-progress",
                        json!({"current":current,"total":total,"label":label}),
                    );
                })
        }
        "desktopScan" => desktop::scan(args, &cfg),
        "desktopIcon" => desktop::icon(args),
        "findLibraryGames" => libraries::find(input),
        "steamRead" | "steamVerify" | "steamPrune" | "steamGames" | "artCurrent"
        | "artLogoPosition" | "artOfficial" => steam::query(method, first, &cfg, dir),
        _ => art::handle(method, first, &cfg),
    }
}

fn uninstall(args: &[String]) -> Result<()> {
    let selected = |flag: &str| args.iter().any(|arg| arg == flag);
    if selected("--purge-steam") {
        ensure!(!steam::running()?, "Close Steam before uninstalling.");
        let settings = Settings::load()?;
        settings.edit(|cfg| {
            steam::handle("steamPurge", &[json!({"dryRun":false})], cfg, &settings.dir)
        })?;
    }
    if selected("--delete-desktop-icons") {
        let failures = desktop::cleanup()?;
        if !failures.is_empty() {
            shell::alert(&failures.join("\n"))
        }
    }
    if selected("--delete-app-data") {
        config::wipe(None)?
    }
    Ok(())
}

fn run() -> Result<()> {
    let args: Vec<_> = std::env::args().skip(1).collect();
    match args.first().map(String::as_str) {
        Some("--desktop-shortcut-helper") => {
            return desktop::run_shortcut_helper(args.get(1).context("Missing helper pipe")?)
        }
        Some("--update-helper") => return update::run_helper(),
        Some("--uninstall-cleanup") => return uninstall(&args),
        _ => {}
    }
    tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _, _| {
            if let Some(window) = app.get_webview_window("main") {
                let _ = window.unminimize();
                let _ = window.set_focus();
            }
        }))
        .setup(|app| {
            app.get_webview_window("main")
                .context("Missing main window")?
                .with_webview(|view| unsafe {
                    let result = view
                        .controller()
                        .CoreWebView2()
                        .and_then(|webview| webview.Settings())
                        .and_then(|settings| settings.SetAreDefaultContextMenusEnabled(false));
                    if let Err(error) = result {
                        eprintln!("Could not disable browser menus: {error}");
                    }
                })?;
            app.manage(Settings::load()?);
            std::thread::spawn(update::reclaim_finished_helpers);
            Ok(())
        })
        .manage(Writes::default())
        .manage(art::Covers::default())
        .manage(scanner::ScanCache::default())
        .on_window_event(|window, event| {
            if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                if window.state::<Writes>().0.try_lock().is_err() {
                    api.prevent_close()
                }
            }
        })
        .invoke_handler(tauri::generate_handler![
            request,
            wallpaper::wallpaper_source,
            wallpaper::set_wallpaper
        ])
        .build(tauri::generate_context!())?
        .run(|_, event| {
            if matches!(event, tauri::RunEvent::Exit) {
                update::cleanup()
            }
        });
    Ok(())
}

fn main() {
    if let Err(error) = run() {
        shell::alert(&format!("{error:#}"));
        std::process::exit(1);
    }
}
