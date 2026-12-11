use super::{env_path, Game};
use anyhow::{anyhow, bail, ensure, Context, Result};
use std::{
    collections::{HashMap, HashSet},
    fs::{self, File},
    io::{self, Read, Seek, SeekFrom},
    path::Path,
    time::SystemTime,
};

// Playnite uses LiteDB 5 (file format 8). The reader only needs the header
// collection map, committed pages, and four top-level BSON fields.
// Format reference: https://github.com/litedb-org/LiteDB/tree/v5.0.21/LiteDB/Engine
const PAGE_SIZE: usize = 8192;
const MAX_LOG_BYTES: u64 = 256 << 20;
const MAX_DOCUMENT_BYTES: usize = 16 << 20;
const STEAM_PLUGIN: &str = "cb91dfc9-b977-43bf-8e70-55f46e410fab";

pub(super) fn games() -> Result<Vec<Game>> {
    let Some(local) = env_path("LOCALAPPDATA") else {
        return Ok(Vec::new());
    };
    let Some(roaming) = env_path("APPDATA") else {
        return Ok(Vec::new());
    };
    let exe = local.join("Playnite/Playnite.DesktopApp.exe");
    let db_path = roaming.join("Playnite/library/games.db");
    if !exe.is_file() || !db_path.is_file() {
        return Ok(Vec::new());
    }
    let log_path = db_path.with_file_name("games-log.db");
    for _ in 0..2 {
        let before = (stamp(&db_path)?, stamp(&log_path)?);
        let result = read_games(&exe, &db_path, &log_path);
        let after = (stamp(&db_path)?, stamp(&log_path)?);
        if before == after {
            return result.context(
                "Could not read the Playnite library. If Playnite is open, close it and try again.",
            );
        }
    }
    bail!("Playnite changed its library while it was being read. Close Playnite and try again.");
}

fn stamp(file: &Path) -> io::Result<Option<(u64, SystemTime)>> {
    match fs::metadata(file) {
        Ok(meta) => Ok(Some((meta.len(), meta.modified()?))),
        Err(err) if err.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(err) => Err(err),
    }
}

type Page = [u8; PAGE_SIZE];

struct Database {
    data: File,
    log: Option<File>,
    overlay: HashMap<u32, u64>,
}

impl Database {
    fn open(data: &Path, log: &Path) -> Result<Self> {
        let data = File::open(data)?;
        let mut log = match File::open(log) {
            Ok(file) => Some(file),
            Err(err) if err.kind() == io::ErrorKind::NotFound => None,
            Err(err) => return Err(err.into()),
        };
        let mut overlay = HashMap::new();
        if let Some(log) = &mut log {
            let size = log.metadata()?.len();
            ensure!(
                size <= MAX_LOG_BYTES,
                "The Playnite transaction log is too large."
            );
            let mut page = [0; PAGE_SIZE];
            let mut pending: HashMap<u32, Vec<(u32, u64)>> = HashMap::new();
            for i in 0..size / PAGE_SIZE as u64 {
                log.read_exact(&mut page)?;
                if page.iter().all(|byte| *byte == 0) {
                    continue;
                }
                let tx = u32_at(&page, 14).unwrap();
                let id = u32_at(&page, 0).unwrap();
                pending
                    .entry(tx)
                    .or_default()
                    .push((id, i * PAGE_SIZE as u64));
                if page[18] == 1 {
                    overlay.extend(pending.remove(&tx).unwrap());
                }
            }
        }
        Ok(Self { data, log, overlay })
    }

    fn read(&mut self, id: u32, page: &mut Page) -> Result<()> {
        let (source, position) = match self.overlay.get(&id) {
            Some(offset) => (self.log.as_mut().unwrap(), *offset),
            None => (&mut self.data, u64::from(id) * PAGE_SIZE as u64),
        };
        source.seek(SeekFrom::Start(position))?;
        source.read_exact(page)?;
        ensure!(u32_at(page, 0) == Some(id), "Invalid Playnite page number.");
        Ok(())
    }
}

fn read_games(exe: &Path, path: &Path, log: &Path) -> Result<Vec<Game>> {
    let mut db = Database::open(path, log)?;
    let mut page = [0; PAGE_SIZE];
    db.read(0, &mut page)?;
    ensure!(
        page[4] == 1 && &page[32..59] == b"** This is a LiteDB file **" && page[59] == 8,
        "Unsupported Playnite database format."
    );
    let mut collections = HashSet::new();
    for field in bson_fields(&page[192..]).context("Invalid Playnite collection map.")? {
        if field.kind == 0x10
            && matches!(field.name.to_ascii_lowercase().as_str(), "game" | "games")
        {
            collections.insert(u32_at(field.data, 0).unwrap());
        }
    }
    if collections.is_empty() {
        return Ok(Vec::new());
    }
    let last_page = u32_at(&page, 64).unwrap();
    let max_page = (db.data.metadata()?.len() / PAGE_SIZE as u64)
        .saturating_sub(1)
        .max(u64::from(db.overlay.keys().copied().max().unwrap_or(0)));
    ensure!(
        u64::from(last_page) <= max_page,
        "Incomplete Playnite database."
    );
    let mut games = Vec::new();
    for id in 1..=last_page {
        db.read(id, &mut page)?;
        let collection = u32_at(&page, 19).unwrap();
        if page[4] != 4 || !collections.contains(&collection) || page[23] == 0 {
            continue;
        }
        for index in 0..=page[30] {
            let Some(block) = block_at(&page, index)? else {
                continue;
            };
            if block[0] != 0 {
                continue;
            }
            let data = document(&mut db, collection, block)?;
            if let Some((id, name)) =
                playnite_entry(&data).context("Invalid Playnite game record.")?
            {
                games.push(Game::new(
                    exe,
                    &id,
                    &name,
                    format!("--hidesplashscreen --start {id}"),
                ));
            }
        }
    }
    Ok(games)
}

fn block_at(page: &Page, index: u8) -> Result<Option<&[u8]>> {
    ensure!(
        index <= page[30] && page[30] < u8::MAX,
        "Invalid Playnite block index."
    );
    let slot = PAGE_SIZE - (usize::from(index) + 1) * 4;
    let offset = usize::from(u16::from_le_bytes(page[slot + 2..slot + 4].try_into()?));
    if offset == 0 {
        return Ok(None);
    }
    let size = usize::from(u16::from_le_bytes(page[slot..slot + 2].try_into()?));
    let footer = PAGE_SIZE - (usize::from(page[30]) + 1) * 4;
    ensure!(
        offset >= 32 && size >= 6 && offset + size <= footer,
        "Invalid Playnite block size."
    );
    Ok(Some(&page[offset..offset + size]))
}

fn document(db: &mut Database, collection: u32, root: &[u8]) -> Result<Vec<u8>> {
    let mut data = root[6..].to_vec();
    let mut next = (u32_at(root, 1).unwrap(), root[5]);
    let mut visited = HashSet::new();
    let mut page = [0; PAGE_SIZE];
    while next.0 != u32::MAX {
        ensure!(
            visited.insert(next) && visited.len() <= 4096,
            "Invalid Playnite document chain."
        );
        db.read(next.0, &mut page)?;
        ensure!(
            page[4] == 4 && u32_at(&page, 19) == Some(collection),
            "Invalid Playnite document page."
        );
        let block =
            block_at(&page, next.1)?.ok_or_else(|| anyhow!("Missing Playnite document block."))?;
        ensure!(
            block[0] == 1 && data.len() + block.len() - 6 <= MAX_DOCUMENT_BYTES,
            "Invalid Playnite document size."
        );
        data.extend_from_slice(&block[6..]);
        next = (u32_at(block, 1).unwrap(), block[5]);
    }
    Ok(data)
}

fn u32_at(bytes: &[u8], offset: usize) -> Option<u32> {
    Some(u32::from_le_bytes(
        bytes.get(offset..offset + 4)?.try_into().ok()?,
    ))
}

struct Field<'a> {
    name: &'a str,
    kind: u8,
    data: &'a [u8],
}

fn bson_fields(mut bytes: &[u8]) -> Option<Vec<Field<'_>>> {
    let length = u32_at(bytes, 0)? as usize;
    if length < 5 || *bytes.get(length - 1)? != 0 {
        return None;
    }
    bytes = &bytes[4..length - 1];
    let mut fields = Vec::new();
    while let Some((&kind, tail)) = bytes.split_first() {
        let end = tail.iter().position(|byte| *byte == 0)?;
        let name = std::str::from_utf8(&tail[..end]).ok()?;
        bytes = &tail[end + 1..];
        let size = match kind {
            0x01 | 0x09 | 0x12 => 8,
            0x02 => (u32_at(bytes, 0)? as usize).checked_add(4)?,
            0x03 | 0x04 => u32_at(bytes, 0)? as usize,
            0x05 => (u32_at(bytes, 0)? as usize).checked_add(5)?,
            0x07 => 12,
            0x08 => 1,
            0x0a | 0x7f | 0xff => 0,
            0x10 => 4,
            0x13 => 16,
            _ => return None,
        };
        let (data, rest) = bytes.split_at_checked(size)?;
        fields.push(Field { name, kind, data });
        bytes = rest;
    }
    Some(fields)
}

fn guid(field: &Field<'_>) -> Option<String> {
    if field.kind != 0x05 || field.data.len() != 21 || field.data[4] != 4 {
        return None;
    }
    let b = &field.data[5..];
    Some(format!(
        "{:08x}-{:04x}-{:04x}-{:02x}{:02x}-{:02x}{:02x}{:02x}{:02x}{:02x}{:02x}",
        u32_at(b, 0)?,
        u16::from_le_bytes([b[4], b[5]]),
        u16::from_le_bytes([b[6], b[7]]),
        b[8],
        b[9],
        b[10],
        b[11],
        b[12],
        b[13],
        b[14],
        b[15],
    ))
}

fn playnite_entry(data: &[u8]) -> Option<Option<(String, String)>> {
    let mut installed = false;
    let mut id = None;
    let mut plugin = None;
    let mut name = None;
    for field in bson_fields(data)? {
        match field.name.to_ascii_lowercase().as_str() {
            "isinstalled" if field.kind == 0x08 => installed = field.data == [1],
            "_id" => id = guid(&field),
            "pluginid" => plugin = guid(&field),
            "name"
                if field.kind == 0x02 && field.data.len() >= 5 && field.data.last() == Some(&0) =>
            {
                name = std::str::from_utf8(&field.data[4..field.data.len() - 1]).ok();
            }
            _ => {}
        }
    }
    Some(match (installed, id, name.filter(|s| !s.is_empty())) {
        (true, Some(id), Some(name)) if plugin.as_deref() != Some(STEAM_PLUGIN) => {
            Some((id, name.into()))
        }
        _ => None,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_installed_game_from_latest_confirmed_page() -> Result<()> {
        fn bson(fields: &[u8]) -> Vec<u8> {
            let mut out = ((fields.len() + 5) as u32).to_le_bytes().to_vec();
            out.extend(fields);
            out.push(0);
            out
        }
        fn game_page(installed: bool, tx: u8, confirmed: bool) -> Page {
            let mut document = b"\x05_id\0\x10\0\0\0\x04".to_vec();
            document.extend(1..=16);
            document.extend(b"\x02Name\0\x05\0\0\0Game\0\x08IsInstalled\0");
            document.push(installed.into());
            let document = bson(&document);
            let mut page = [0; PAGE_SIZE];
            page[0] = 2;
            page[4] = 4;
            page[14] = tx;
            page[18] = confirmed.into();
            page[19] = 1;
            page[23] = 1;
            page[33..38].fill(255);
            page[38..38 + document.len()].copy_from_slice(&document);
            page[PAGE_SIZE - 4..PAGE_SIZE - 2]
                .copy_from_slice(&((document.len() + 6) as u16).to_le_bytes());
            page[PAGE_SIZE - 2] = 32;
            page
        }
        let dir = tempfile::tempdir()?;
        let db = dir.path().join("games.db");
        let wal = dir.path().join("games-log.db");
        let mut header = [0; PAGE_SIZE];
        header[4] = 1;
        header[32..59].copy_from_slice(b"** This is a LiteDB file **");
        header[59] = 8;
        header[64] = 2;
        let map = bson(b"\x10games\0\x01\0\0\0");
        header[192..192 + map.len()].copy_from_slice(&map);
        let mut collection = [0; PAGE_SIZE];
        collection[0] = 1;
        collection[4] = 2;
        fs::write(
            &db,
            [header, collection, game_page(false, 0, false)].concat(),
        )?;
        fs::write(
            &wal,
            [game_page(true, 1, true), game_page(false, 2, false)].concat(),
        )?;
        let games = read_games(&dir.path().join("Playnite.DesktopApp.exe"), &db, &wal)?;
        assert_eq!(games.len(), 1);
        assert_eq!(games[0].display_name, "Game");
        assert_eq!(
            games[0].launch_options,
            "--hidesplashscreen --start 04030201-0605-0807-090a-0b0c0d0e0f10"
        );
        Ok(())
    }
}
