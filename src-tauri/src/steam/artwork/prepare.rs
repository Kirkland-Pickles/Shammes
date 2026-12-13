use super::providers::{client, download, metadata};
use super::transaction::{Batch, Journal};
use super::{
    asset_dir, entry_stem, grid_file, hashed_icon, logo_file, native_id, purge, stock_file, str_at,
    transaction, valid_hash, Account, Object, EXTENSIONS, KINDS,
};
use crate::images::{bounded, decode, encode};
use anyhow::{ensure, Context, Result};
use image::{DynamicImage, ImageFormat};
use reqwest::blocking::Client;
use serde_json::{json, Value};
use std::{
    fs,
    path::{Path, PathBuf},
};
pub fn copy_renamed(
    account: &Account,
    batch: &mut Batch,
    previous: &Object,
    next: &mut Object,
) -> Result<()> {
    let old_id = entry_stem(previous);
    let new_id = entry_stem(next);
    let mut pairs: Vec<_> = (0..KINDS.len())
        .flat_map(|kind| {
            EXTENSIONS.map(|ext| {
                (
                    grid_file(account, old_id, kind, ext),
                    grid_file(account, new_id, kind, ext),
                )
            })
        })
        .collect();
    pairs.push((
        grid_file(account, old_id, 4, "ico"),
        grid_file(account, new_id, 4, "ico"),
    ));
    pairs.push((logo_file(account, old_id), logo_file(account, new_id)));
    for (source, dest) in pairs {
        if !batch.exists(&dest) && batch.exists(&source) {
            account.ensure_art_path(&source)?;
            account.ensure_art_path(&dest)?;
            batch.copy(&source, dest.clone())?;
        }
        if batch.exists(&dest)
            && source
                .to_string_lossy()
                .eq_ignore_ascii_case(previous.text("icon"))
        {
            next.set_text("icon", &dest.to_string_lossy());
        }
    }
    Ok(())
}

fn position_bytes(batch: &Batch, file: &Path, position: &Value) -> Result<Vec<u8>> {
    let mut data = match batch.get(file)? {
        Some(bytes) => serde_json::from_slice::<Value>(&bytes)
            .context("Could not read the existing logo position.")?,
        None => json!({"nVersion": 1}),
    };
    let obj = data
        .as_object_mut()
        .context("Could not read the existing logo position.")?;
    if position.is_null() {
        obj.remove("logoPosition");
    } else {
        let pinned = str_at(position, "pinnedPosition");
        ensure!(
            [
                "BottomLeft",
                "UpperLeft",
                "CenterCenter",
                "UpperCenter",
                "BottomCenter"
            ]
            .contains(&pinned),
            "Choose a valid logo position."
        );
        let mut old = obj
            .get("logoPosition")
            .and_then(Value::as_object)
            .cloned()
            .unwrap_or_default();
        for key in ["nWidthPct", "nHeightPct"] {
            if let Some(size) = position.get(key) {
                ensure!(
                    size.as_f64().is_some_and(|n| n > 0.0 && n <= 100.0),
                    "Invalid logo size."
                );
                old.insert(key.into(), size.clone());
            } else {
                old.entry(key).or_insert(json!(50));
            }
        }
        old.insert("pinnedPosition".into(), json!(pinned));
        obj.insert("logoPosition".into(), json!(old));
    }
    obj.entry("nVersion").or_insert(json!(1));
    Ok(serde_json::to_vec(&data)?)
}

fn ico(png: &[u8], width: u32, height: u32) -> Vec<u8> {
    let mut file = vec![
        0,
        0,
        1,
        0,
        1,
        0,
        width as u8,
        height as u8,
        0,
        0,
        1,
        0,
        32,
        0,
    ];
    file.extend((png.len() as u32).to_le_bytes());
    file.extend(22u32.to_le_bytes());
    file.extend(png);
    file
}

type Edits = Vec<(PathBuf, Option<Vec<u8>>)>;

struct Target {
    stem: u32,
    kind: usize,
    native: bool,
}

struct Selection {
    edits: Edits,
    applied: Option<PathBuf>,
    icon: Option<String>,
}

pub struct Apply {
    client: Client,
    key: String,
    pub lines: Vec<String>,
    pub saved: usize,
    pub failed: usize,
}

impl Apply {
    pub fn new(cfg: &Value) -> Result<Self> {
        Ok(Self {
            client: client()?,
            key: str_at(cfg, "api_key").trim().into(),
            lines: Vec::new(),
            saved: 0,
            failed: 0,
        })
    }

    pub fn reject(&mut self, row: &mut Value, message: &str) {
        let selected = row["art"]
            .as_object()
            .into_iter()
            .flat_map(|obj| obj.iter())
            .filter(|(_, item)| item["automatic"] != true && item["current"] != true)
            .map(|(key, _)| key.clone())
            .collect::<Vec<_>>();
        self.failed += selected.len().max(1);
        row["failedKinds"] = json!(selected);
        self.lines.push(message.into());
    }

    pub fn row(
        &mut self,
        account: &Account,
        journal: &mut Journal,
        batch: &mut Batch,
        row: &mut Value,
        mut entry: Option<&mut Object>,
    ) -> Result<()> {
        let native = row["source"] == "steam";
        let Some(stem) = (if native {
            native_id(row)
        } else {
            entry.as_deref().map(entry_stem)
        }) else {
            self.reject(row, "Invalid Steam AppID.");
            return Ok(());
        };
        let display = str_at(row, "display").to_owned();
        for (kind, name) in KINDS.into_iter().enumerate() {
            let selected = row["art"][name].clone();
            if selected.is_null()
                || selected["automatic"] == true
                || selected["current"] == true
                || selected["appliedFile"]
                    .as_str()
                    .is_some_and(|file| !file.is_empty())
            {
                continue;
            }
            let result = self
                .selection(
                    account,
                    journal,
                    batch,
                    Target { stem, kind, native },
                    &selected,
                )
                .and_then(|change| {
                    for (path, _) in &change.edits {
                        account.ensure_art_path(path)?;
                    }
                    batch.extend(change.edits)?;
                    Ok((change.applied, change.icon))
                });
            match result {
                Ok((applied, icon)) => {
                    if let (Some(entry), Some(icon)) = (entry.as_deref_mut(), icon) {
                        account.record_icon(journal, entry, &icon);
                    }
                    if let Some(file) = applied {
                        row["art"][name]["appliedFile"] = json!(file);
                        self.lines.push(format!(
                            "{display} [{name}]: saved {}.",
                            file.file_name().unwrap().to_string_lossy()
                        ));
                    } else {
                        row["art"].as_object_mut().unwrap().remove(name);
                        self.lines
                            .push(format!("{display} [{name}]: restored default artwork."));
                    }
                    self.saved += 1;
                    row["appliedKinds"]
                        .as_array_mut()
                        .unwrap()
                        .push(json!(name));
                }
                Err(error) => {
                    self.failed += 1;
                    row["failedKinds"].as_array_mut().unwrap().push(json!(name));
                    self.lines.push(format!("{display} [{name}]: {error}"));
                }
            }
        }
        if let Some(position) = row.get("logoPosition") {
            let file = logo_file(account, stem);
            let result = account
                .ensure_art_path(&file)
                .and_then(|_| position_bytes(batch, &file, position))
                .and_then(|bytes| batch.set(file, Some(bytes)));
            match result {
                Ok(()) => {
                    row["logoPositionApplied"] = json!(true);
                    self.saved += 1;
                    self.lines.push(format!("{display}: logo position saved."));
                }
                Err(error) => {
                    self.failed += 1;
                    self.lines.push(format!("{display}: {error}"));
                }
            }
        }
        Ok(())
    }

    fn selection(
        &self,
        account: &Account,
        journal: &Journal,
        batch: &Batch,
        Target { stem, kind, native }: Target,
        selected: &Value,
    ) -> Result<Selection> {
        let mut edits = Vec::new();
        let mut icon = None;
        if selected["reset"] == true {
            if kind == 4 && native {
                let dir = asset_dir(&account.root, stem);
                let (path, record) = journal
                    .files
                    .iter()
                    .find(|(path, _)| {
                        path.parent() == Some(dir.as_path()) && hashed_icon(path).is_some()
                    })
                    .context("Choose Stock Steam artwork to restore this icon.")?;
                ensure!(
                    transaction::file_signature(path)? == record.after,
                    "Steam artwork changed after the app wrote it."
                );
                let original = record
                    .before
                    .as_deref()
                    .map(|backup| {
                        bounded(fs::File::open(purge::safe_backup(
                            backup,
                            &account.undo_dir.join("artwork"),
                        )?)?)
                    })
                    .transpose()?;
                edits.push((path.clone(), original));
            } else {
                for extension in EXTENSIONS {
                    let file = grid_file(account, stem, kind, extension);
                    if batch.exists(&file) {
                        edits.push((file, None));
                    }
                }
                if kind == 4 {
                    let file = grid_file(account, stem, kind, "ico");
                    if batch.exists(&file) {
                        edits.push((file, None));
                    }
                    icon = Some(String::new());
                }
            }
            return Ok(Selection {
                edits,
                applied: None,
                icon,
            });
        }
        let file = str_at(selected, "file");
        let url = str_at(selected, "url");
        let bytes = if !file.is_empty() {
            let icon_file = Path::new(file)
                .extension()
                .and_then(|ext| ext.to_str())
                .is_some_and(|ext| {
                    ["exe", "dll", "ico"].contains(&ext.to_ascii_lowercase().as_str())
                });
            if kind == 4 && icon_file {
                crate::desktop::preview_png(file, Some(0))?
            } else {
                bounded(fs::File::open(file).context("Could not open the selected artwork.")?)?
            }
        } else {
            download(&self.client, url)?.context("Artwork download failed (404).")?
        };
        let (format, decoded) = decode(&bytes)?;
        if native && kind == 4 {
            let dir = asset_dir(&account.root, stem);
            let existing =
                stock_file(account, stem, kind).filter(|path| path.parent() == Some(dir.as_path()));
            let hash = existing
                .as_ref()
                .and_then(|path| hashed_icon(path))
                .map(str::to_owned)
                .or_else(|| {
                    metadata(&self.client, &self.key, stem)
                        .ok()
                        .map(|info| str_at(&info, "icon").to_owned())
                        .filter(|hash| valid_hash(hash))
                })
                .context("Steam icon cache filename is unavailable.")?;
            let dest = dir.join(format!("{hash}.jpg"));
            let rgb = DynamicImage::ImageRgb8(decoded.to_rgb8());
            edits.push((dest.clone(), Some(encode(&rgb, ImageFormat::Jpeg)?)));
            return Ok(Selection {
                edits,
                applied: Some(dest),
                icon,
            });
        }
        let (extension, bytes) = match format {
            ImageFormat::WebP | ImageFormat::Png => ("png", bytes),
            ImageFormat::Jpeg => ("jpg", bytes),
            _ => ("png", encode(&decoded, ImageFormat::Png)?),
        };
        let extension = if kind == 4 { "png" } else { extension };
        let dest = grid_file(account, stem, kind, extension);
        let mut applied = dest.clone();
        for alternative in EXTENSIONS {
            let other = grid_file(account, stem, kind, alternative);
            if other != dest && batch.exists(&other) {
                edits.push((other, None));
            }
        }
        if kind == 4 && format == ImageFormat::Png {
            let ico_path = grid_file(account, stem, 4, "ico");
            let ico_file = if decoded.width() > 256 || decoded.height() > 256 {
                let size = decoded.thumbnail(256, 256);
                ico(
                    &encode(&size, ImageFormat::Png)?,
                    size.width(),
                    size.height(),
                )
            } else {
                ico(&bytes, decoded.width(), decoded.height())
            };
            edits.push((ico_path.clone(), Some(ico_file)));
            icon = Some(ico_path.to_string_lossy().into_owned());
            applied = ico_path;
        }
        if kind == 3 {
            let file = logo_file(account, stem);
            if !batch.exists(&file) {
                let bytes = position_bytes(batch, &file, &json!({"pinnedPosition": "BottomLeft"}))?;
                edits.push((file, Some(bytes)));
            }
        }
        edits.push((dest, Some(bytes)));
        Ok(Selection {
            edits,
            applied: Some(applied),
            icon,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn png_in_ico_still_decodes_as_an_icon() -> Result<()> {
        let image = DynamicImage::new_rgba8(48, 48);
        let png = encode(&image, ImageFormat::Png)?;
        let (format, decoded) = decode(&ico(&png, 48, 48))?;
        assert_eq!(format, ImageFormat::Ico);
        assert_eq!(decoded.width(), 48);
        assert_eq!(decoded.height(), 48);
        Ok(())
    }
}
