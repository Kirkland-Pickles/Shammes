mod playnite;
mod registry;

use std::{
    collections::BTreeMap,
    env, fs,
    io::{self, Read},
    path::{Path, PathBuf},
};

use anyhow::{bail, Result};
use rusqlite::{Connection, OpenFlags};
use serde::Serialize;
use serde_json::Value;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Game {
    id: String,
    exe_path: PathBuf,
    start_dir: PathBuf,
    display_name: String,
    launch_options: String,
    shortcut_key: String,
}

impl Game {
    fn new(exe: &Path, id: &str, name: &str, args: String) -> Self {
        Self {
            id: id.into(),
            exe_path: exe.into(),
            start_dir: exe.parent().unwrap_or(exe).into(),
            display_name: name.into(),
            shortcut_key: crate::steam::shortcut_key(&exe.to_string_lossy(), &args),
            launch_options: args,
        }
    }
}

pub fn find(source: &str) -> Result<Value> {
    let games = match source {
        "gog" => registry::gog()?,
        "epic" => registry::epic()?,
        "ea" => registry::ea()?,
        "ubisoft" => registry::ubisoft()?,
        "amazon" => sqlite_games(true)?,
        "itch" => sqlite_games(false)?,
        "playnite" => playnite::games()?,
        _ => bail!("Unknown game library."),
    };
    let mut games: Vec<_> = games
        .into_iter()
        .map(|game| (game.id.clone(), game))
        .collect::<BTreeMap<_, _>>()
        .into_values()
        .collect();
    games.sort_by_cached_key(|game| game.display_name.to_lowercase());
    Ok(serde_json::to_value(games)?)
}

fn env_path(name: &str) -> Option<PathBuf> {
    env::var_os(name)
        .map(PathBuf::from)
        .filter(|path| path.is_absolute())
}

fn entries(dir: &Path) -> io::Result<Vec<fs::DirEntry>> {
    match fs::read_dir(dir) {
        Ok(entries) => entries.collect(),
        Err(err) if err.kind() == io::ErrorKind::NotFound => Ok(Vec::new()),
        Err(err) => Err(err),
    }
}

fn is_extension(path: &Path, extension: &str) -> bool {
    path.extension()
        .is_some_and(|ext| ext.eq_ignore_ascii_case(extension))
}

fn bounded_file(path: &Path, limit: u64) -> Result<Vec<u8>> {
    let mut bytes = Vec::new();
    fs::File::open(path)?
        .take(limit + 1)
        .read_to_end(&mut bytes)?;
    if bytes.len() as u64 > limit {
        bail!("File is too large.");
    }
    Ok(bytes)
}

fn json(path: &Path) -> Result<Value> {
    let bytes = bounded_file(path, 4 << 20)?;
    Ok(serde_json::from_slice(
        bytes.strip_prefix(b"\xEF\xBB\xBF").unwrap_or(&bytes),
    )?)
}

fn safe_id(id: &str) -> bool {
    !id.is_empty()
        && id
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || b"_.:-".contains(&c))
}

fn digits(id: &str) -> bool {
    !id.is_empty() && id.bytes().all(|c| c.is_ascii_digit())
}

fn sqlite_games(amazon: bool) -> Result<Vec<Game>> {
    let Some(local) = env_path("LOCALAPPDATA") else {
        return Ok(Vec::new());
    };
    if amazon {
        return sqlite_installs(
            &local.join("Amazon Games/App/Amazon Games.exe"),
            &local.join("Amazon Games/Data/Games/Sql/GameInstallInfo.sqlite"),
            true,
        );
    }
    let Some(roaming) = env_path("APPDATA") else {
        return Ok(Vec::new());
    };
    sqlite_installs(
        &local.join("itch/itch-setup.exe"),
        &roaming.join("itch/db/butler.db"),
        false,
    )
}

fn sqlite_installs(exe: &Path, file: &Path, amazon: bool) -> Result<Vec<Game>> {
    if !exe.is_file() || !file.is_file() {
        return Ok(Vec::new());
    }
    let db = Connection::open_with_flags(file, OpenFlags::SQLITE_OPEN_READ_ONLY)?;
    let sql = if amazon {
        "SELECT CAST(Id AS TEXT), ProductTitle FROM DbSet WHERE Installed = 1"
    } else {
        "SELECT DISTINCT CAST(games.id AS TEXT), games.title FROM caves JOIN games ON games.id = caves.game_id"
    };
    let mut statement = db.prepare(sql)?;
    let mut rows = statement.query([])?;
    let mut games = Vec::new();
    while let Some(row) = rows.next()? {
        let Some(id) = row.get::<_, Option<String>>(0)? else {
            continue;
        };
        let Some(name) = row.get::<_, Option<String>>(1)? else {
            continue;
        };
        if name.is_empty() || !(if amazon { safe_id(&id) } else { digits(&id) }) {
            continue;
        }
        let args = if amazon {
            format!("amazon-games://play/{id}")
        } else {
            format!("--appname itch --run-game {id}")
        };
        games.push(Game::new(exe, &id, &name, args));
    }
    Ok(games)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sqlite_import_keeps_games_sharing_one_launcher_distinct() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let exe = dir.path().join("Amazon Games.exe");
        let db = dir.path().join("games.db");
        fs::write(&exe, [])?;
        Connection::open(&db)?.execute_batch(
            "CREATE TABLE DbSet(Id, ProductTitle, Installed);
             INSERT INTO DbSet VALUES ('aa', 'A', 1), ('bb', 'B', 1), ('cc', 'C', 0);",
        )?;
        let games = sqlite_installs(&exe, &db, true)?;
        assert_eq!(games.len(), 2);
        assert_eq!(games[0].launch_options, "amazon-games://play/aa");
        assert_ne!(games[0].shortcut_key, games[1].shortcut_key);
        Ok(())
    }
}
