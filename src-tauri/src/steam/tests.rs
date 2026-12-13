use super::transaction::{Batch, Journal};
use super::*;

fn fixture() -> Result<(tempfile::TempDir, PathBuf, Account, Account)> {
    let dir = tempfile::tempdir()?;
    let root = dir.path().join("Steam");
    let config = dir.path().join("AppData/Shammes");
    fs::create_dir_all(&config)?;
    for id in ["1", "2"] {
        fs::create_dir_all(root.join("userdata").join(id).join("config/grid"))?;
    }
    fs::write(root.join("steam.exe"), [])?;
    let a = Account::from_config(&json!({"steam_path": root, "steam_user_id": "1"}), &config)?;
    let b = Account::from_config(&json!({"steam_path": root, "steam_user_id": "2"}), &config)?;
    Ok((dir, config, a, b))
}

#[test]
fn shortcut_id_matches_python_vector() {
    assert_eq!(shortcut_id(r#""C:\Games\Foo\foo.exe""#, "Foo"), 4101564039);
}

#[test]
fn shared_launchers_and_stale_appids_keep_separate_identities() -> Result<()> {
    let (_dir, _config, a, b) = fixture()?;
    let runner = r#"C:\Library\launcher.exe"#;
    let mut entries = Vec::new();
    let mut batch = Batch::new(&a);
    let mut lines = Vec::new();
    for (title, args) in [("First", "-start 123"), ("Second", "-start 456")] {
        let row = json!({"display": title, "exe": runner, "launchOptions": args});
        assert!(
            write::upsert(&a, &mut entries, &mut batch, &row, &mut lines)?
                .unwrap()
                .1
        );
    }
    let row = json!({"appid": entries[0].appid(), "exe": runner, "launchOptions": "-start 123", "steamAccount": a.scope, "stale": true});
    assert_eq!(find_row(&entries, &row), Some(0));
    assert_eq!(find_row(&entries[1..], &row), None);
    assert!(!b.row_matches(&row));
    Ok(())
}

#[test]
fn purge_only_lists_proven_artwork_and_shortcuts_for_the_selected_account() -> Result<()> {
    let (_dir, config, a, b) = fixture()?;
    let entry = vdf::entry("A", r#""C:\Game.exe""#, r"C:\", "", Some("Shammes"));
    let mut untagged = vdf::entry("A", r#""C:\Game.exe""#, r"C:\", "", None);
    untagged.set_text("icon", "external.ico");
    transaction::atomic(&a.shortcuts, &vdf::dump(std::slice::from_ref(&entry))?)?;
    transaction::atomic(&b.shortcuts, &vdf::dump(&[untagged])?)?;
    let name = format!("{}p.png", entry.appid() as u32);
    let original = a.grid.join(&name);
    let external = b.grid.join(&name);
    fs::write(&original, b"fixture A")?;
    fs::write(&external, b"fixture B")?;
    let mut journal = Journal::load(&a)?;
    journal.files.insert(
        original.clone(),
        transaction::FileRecord {
            before: None,
            after: transaction::file_signature(&original)?,
        },
    );
    transaction::atomic(
        &a.undo_dir.join("journal.json"),
        &serde_json::to_vec(&journal)?,
    )?;
    fs::write(
        config.join("changes.json"),
        serde_json::to_vec(&json!({
            "shortcuts": [{"appid": entry.appid()}], "files": [{"path": original}],
        }))?,
    )?;
    let plan = purge::run(&b, &config, true)?;
    assert_eq!(plan["removeAppids"], json!([]));
    assert_eq!(plan["deleteFiles"], json!([]));
    let plan = purge::run(&a, &config, true)?;
    assert_eq!(plan["removeAppids"], json!([entry.appid()]));
    assert_eq!(plan["deleteFiles"][0]["path"], json!(original));
    assert_eq!(fs::read(external)?, b"fixture B");
    Ok(())
}

#[test]
fn applies_and_purges_a_mixed_steam_batch_under_one_account() -> Result<()> {
    let (sandbox, config, a, b) = fixture()?;
    let selected = sandbox.path().join("artwork.png");
    let invalid = sandbox.path().join("invalid.png");
    let selected_image = image::RgbaImage::from_pixel(16, 16, image::Rgba([15, 34, 91, 255]));
    let original_image = image::RgbaImage::from_pixel(16, 16, image::Rgba([220, 35, 81, 255]));
    selected_image.save(&selected)?;
    fs::write(&invalid, b"<!DOCTYPE html><title>Not an image</title>")?;
    let unmanaged_exe = sandbox.path().join("Existing.exe");
    let managed_exe = sandbox.path().join("Added.exe");
    fs::write(&unmanaged_exe, b"fixture exe")?;
    fs::write(&managed_exe, b"fixture exe")?;
    let mut existing = vdf::entry(
        "Existing",
        &quote(&unmanaged_exe.to_string_lossy()),
        "",
        "-old",
        None,
    );
    existing.set_text("icon", &unmanaged_exe.to_string_lossy());
    let id = existing.appid();
    let stem = id as u32;
    let original_vdf = vdf::dump(&[existing])?;
    fs::write(&a.shortcuts, &original_vdf)?;
    fs::write(&b.shortcuts, &original_vdf)?;
    let grid = a.grid.join(format!("{stem}p.png"));
    let wide = a.grid.join(format!("{stem}.png"));
    let unrelated = a.grid.join(format!("{stem}_hero.png"));
    let b_icon = b.grid.join(format!("{stem}_icon.ico"));
    for file in [&grid, &wide, &unrelated] {
        original_image.save(file)?;
    }
    fs::write(&b_icon, b"other account icon")?;
    let original_cover = fs::read(&grid)?;
    let mut settings = json!({"steam_path": a.root, "steam_user_id": a.user});
    let position = json!({"pinnedPosition": "UpperLeft", "nWidthPct": 62, "nHeightPct": 45});
    let result = handle(
        "steamAdd",
        &[json!({
            "rows": [{
                "steamAccount": a.scope, "display": "Added", "exe": managed_exe, "source": "folder",
                "art": {"grid": {"file": selected}}
            }],
            "nativeRows": [{
                "steamAccount": a.scope, "display": "Existing", "appid": id, "source": "shortcut",
                "art": {"wide": {"file": selected}, "grid": {"file": invalid}, "icon": {"file": selected}},
                "logoPosition": position
            }]
        })],
        &mut settings,
        &config,
    )?;
    assert_eq!(result["added"], 1);
    assert_eq!(result["artworkSaved"], 4);
    assert_eq!(result["artworkFailed"], 1);
    assert_eq!(result["nativeRows"][0]["failedKinds"], json!(["grid"]));
    assert_eq!(fs::read(&grid)?, original_cover);
    assert_eq!(fs::read(&wide)?, fs::read(&selected)?);
    let a_icon = a.grid.join(format!("{stem}_icon.ico"));
    assert_eq!(a.entries()?.1[0].text("icon"), a_icon.to_string_lossy());
    assert_eq!(&fs::read(&a_icon)?[..6], &[0, 0, 1, 0, 1, 0]);
    let after_apply = fs::read(&a.shortcuts)?;
    let backup_dir = a.shortcuts.parent().unwrap();
    assert!(fs::read_dir(backup_dir)?.flatten().any(|file| {
        file.file_name()
            .to_string_lossy()
            .starts_with("shortcuts.vdf.bak.")
            && fs::read(file.path()).is_ok_and(|bytes| bytes == original_vdf)
    }));
    assert_eq!(fs::read(&b.shortcuts)?, original_vdf);
    let logo_position = a.grid.join(format!("{stem}.json"));
    let saved: Value = serde_json::from_slice(&fs::read(&logo_position)?)?;
    assert_eq!(saved["logoPosition"], position);
    let user_logo = b"{\"nVersion\":1,\"logoPosition\":{\"pinnedPosition\":\"BottomCenter\"}}";
    fs::write(&logo_position, user_logo)?;
    let purged = handle(
        "steamPurge",
        &[json!({"dryRun": false})],
        &mut settings,
        &config,
    )?;
    assert_eq!(purged["removeAppids"].as_array().unwrap().len(), 1);
    assert_eq!(purged["restoreFields"][0]["appid"], id);
    assert_eq!(
        fs::read(backup_dir.join(purged["backup"].as_str().unwrap()))?,
        after_apply
    );
    assert_eq!(fs::read(&a.shortcuts)?, original_vdf);
    assert_eq!(fs::read(&wide)?, original_cover);
    assert_eq!(fs::read(&grid)?, original_cover);
    assert_eq!(fs::read(&unrelated)?, original_cover);
    assert_eq!(fs::read(&logo_position)?, user_logo);
    assert!(!a_icon.exists());
    assert_eq!(fs::read(&b.shortcuts)?, original_vdf);
    assert_eq!(fs::read(&b_icon)?, b"other account icon");
    let added_cover = result["rows"][0]["art"]["grid"]["appliedFile"]
        .as_str()
        .unwrap();
    assert!(!Path::new(added_cover).exists());
    assert!(!a.undo_dir.join("pending.json").exists());
    Ok(())
}

#[test]
fn legacy_icon_without_field_ownership_is_preserved() -> Result<()> {
    let (_sandbox, config, account, _) = fixture()?;
    let mut entry = vdf::entry("Existing", r#""C:\Game.exe""#, "", "", None);
    let icon = account
        .grid
        .join(format!("{}_icon.ico", entry.appid() as u32));
    entry.set_text("icon", &icon.to_string_lossy());
    fs::write(&icon, b"legacy icon")?;
    let original = vdf::dump(&[entry.clone()])?;
    fs::write(&account.shortcuts, &original)?;
    let modified_ms = fs::metadata(&icon)?
        .modified()?
        .duration_since(std::time::UNIX_EPOCH)?
        .as_secs_f64()
        * 1000.0;
    fs::write(
        config.join("changes.json"),
        serde_json::to_vec(&json!({
            "files": [{"path": icon, "size": fs::metadata(&icon)?.len(), "mtimeMs": modified_ms, "before": null}],
            "fields": [{"appid": entry.appid(), "field": "icon", "before": ""}]
        }))?,
    )?;
    let result = purge::run(&account, &config, false)?;
    assert_eq!(result["restoreFields"], json!([]));
    assert_eq!(result["deleteFiles"], json!([]));
    assert_eq!(result["skippedFiles"][0]["path"], json!(icon));
    assert_eq!(fs::read(&account.shortcuts)?, original);
    assert_eq!(fs::read(icon)?, b"legacy icon");
    Ok(())
}
