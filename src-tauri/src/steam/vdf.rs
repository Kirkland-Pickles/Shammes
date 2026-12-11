use anyhow::{bail, ensure, Context, Result};
use std::collections::{BTreeMap, BTreeSet};

#[derive(Clone, Debug, PartialEq)]
pub enum Field {
    Object(Object),
    Text(String),
    Int(i32),
    Float(u32),
    Unsigned(u32),
    Wide(u64),
}

#[derive(Clone, Debug, Default, PartialEq)]
pub struct Object(Vec<(String, Field)>);

impl Object {
    pub fn get(&self, key: &str) -> Option<&Field> {
        self.0
            .iter()
            .find(|(name, _)| name == key)
            .map(|(_, value)| value)
    }

    pub fn object(&self, key: &str) -> Option<&Object> {
        match self.get(key) {
            Some(Field::Object(value)) => Some(value),
            _ => None,
        }
    }

    pub fn text(&self, key: &str) -> &str {
        match self.get(key) {
            Some(Field::Text(value)) => value,
            _ => "",
        }
    }

    pub fn appid(&self) -> i32 {
        match self.get("appid") {
            Some(Field::Int(value)) => *value,
            Some(Field::Unsigned(value)) => *value as i32,
            Some(Field::Wide(value)) => *value as i32,
            _ => 0,
        }
    }

    pub fn has_tag(&self, tag: &str) -> bool {
        self.object("tags").is_some_and(|obj| {
            obj.0
                .iter()
                .any(|(_, field)| matches!(field, Field::Text(text) if text == tag))
        })
    }

    pub fn set(&mut self, key: &str, value: Field) {
        if let Some((_, field)) = self.0.iter_mut().find(|(name, _)| name == key) {
            *field = value;
        } else {
            self.0.push((key.into(), value));
        }
    }

    pub fn set_text(&mut self, key: &str, value: &str) {
        self.set(key, Field::Text(value.into()));
    }
}

pub fn entry(name: &str, exe: &str, start: &str, args: &str, tag: Option<&str>) -> Object {
    let mut obj = Object::default();
    obj.set("appid", Field::Int(super::shortcut_id(exe, name) as i32));
    for (key, value) in [
        ("AppName", name),
        ("Exe", exe),
        ("StartDir", start),
        ("icon", ""),
        ("ShortcutPath", ""),
        ("LaunchOptions", args),
    ] {
        obj.set_text(key, value);
    }
    for (key, value) in [
        ("IsHidden", 0),
        ("AllowDesktopConfig", 1),
        ("AllowOverlay", 1),
        ("OpenVR", 0),
        ("Devkit", 0),
    ] {
        obj.set(key, Field::Int(value));
    }
    obj.set_text("DevkitGameID", "");
    obj.set("DevkitOverrideAppID", Field::Int(0));
    obj.set("LastPlayTime", Field::Int(0));
    obj.set_text("FlatpakAppID", "");
    let mut tags = Object::default();
    if let Some(tag) = tag {
        tags.set_text("0", tag);
    }
    obj.set("tags", Field::Object(tags));
    obj
}

struct Reader<'a>(&'a [u8]);

impl Reader<'_> {
    fn take<const N: usize>(&mut self) -> Result<[u8; N]> {
        ensure!(self.0.len() >= N, "Unexpected EOF in binary VDF");
        let (head, tail) = self.0.split_at(N);
        self.0 = tail;
        Ok(head.try_into().unwrap())
    }

    fn text(&mut self) -> Result<String> {
        let end = self
            .0
            .iter()
            .position(|byte| *byte == 0)
            .context("Unterminated VDF string")?;
        let (head, tail) = self.0.split_at(end);
        self.0 = &tail[1..];
        Ok(std::str::from_utf8(head)?.into())
    }

    fn body(&mut self, depth: usize) -> Result<Object> {
        ensure!(depth < 64, "Binary VDF is nested too deeply");
        let mut fields = Vec::new();
        while depth > 0 || !self.0.is_empty() {
            let [kind] = self.take()?;
            if kind == 8 {
                break;
            }
            let key = self.text()?;
            let value = match kind {
                0 => Field::Object(self.body(depth + 1)?),
                1 => Field::Text(self.text()?),
                2 => Field::Int(i32::from_le_bytes(self.take()?)),
                3 => Field::Float(u32::from_le_bytes(self.take()?)),
                4 => Field::Unsigned(u32::from_le_bytes(self.take()?)),
                7 => Field::Wide(u64::from_le_bytes(self.take()?)),
                _ => bail!("Unknown binary VDF type 0x{kind:x}"),
            };
            fields.push((key, value));
        }
        Ok(Object(fields))
    }
}

pub fn parse(bytes: &[u8]) -> Result<Object> {
    Reader(bytes).body(0)
}

pub fn entries(bytes: &[u8]) -> Result<Vec<Object>> {
    let root = parse(bytes)?;
    let Some(shortcuts) = root.object("shortcuts") else {
        ensure!(bytes.is_empty(), "Binary VDF has no shortcuts object");
        return Ok(Vec::new());
    };
    let mut rows: Vec<_> = shortcuts
        .0
        .iter()
        .map(|(key, value)| {
            let index = key.parse::<usize>()?;
            let Field::Object(row) = value else {
                bail!("Invalid shortcut entry");
            };
            Ok((index, row.clone()))
        })
        .collect::<Result<_>>()?;
    rows.sort_by_key(|(index, _)| *index);
    Ok(rows.into_iter().map(|(_, row)| row).collect())
}

fn cstr(output: &mut Vec<u8>, value: &str) -> Result<()> {
    ensure!(
        !value.contains('\0'),
        "A Steam shortcut field contains a null character"
    );
    output.extend(value.as_bytes());
    output.push(0);
    Ok(())
}

fn write(output: &mut Vec<u8>, name: &str, field: &Field) -> Result<()> {
    output.push(match field {
        Field::Object(_) => 0,
        Field::Text(_) => 1,
        Field::Int(_) => 2,
        Field::Float(_) => 3,
        Field::Unsigned(_) => 4,
        Field::Wide(_) => 7,
    });
    cstr(output, name)?;
    match field {
        Field::Object(obj) => {
            for (key, value) in &obj.0 {
                write(output, key, value)?;
            }
            output.push(8);
        }
        Field::Text(text) => cstr(output, text)?,
        Field::Int(num) => output.extend(num.to_le_bytes()),
        Field::Float(num) | Field::Unsigned(num) => output.extend(num.to_le_bytes()),
        Field::Wide(num) => output.extend(num.to_le_bytes()),
    }
    Ok(())
}

pub fn dump(entries: &[Object]) -> Result<Vec<u8>> {
    let mut output = vec![0];
    cstr(&mut output, "shortcuts")?;
    for (index, entry) in entries.iter().enumerate() {
        write(
            &mut output,
            &index.to_string(),
            &Field::Object(entry.clone()),
        )?;
    }
    output.extend([8, 8]);
    Ok(output)
}

fn by_id(entries: &[Object]) -> Result<BTreeMap<i32, &Object>> {
    let indexed: BTreeMap<_, _> = entries.iter().map(|entry| (entry.appid(), entry)).collect();
    ensure!(
        entries.len() == indexed.len(),
        "Steam shortcuts have duplicate AppIDs"
    );
    Ok(indexed)
}

pub fn rebase(original: &[u8], staged: &[u8], live: &[u8]) -> Result<Vec<u8>> {
    let original = entries(original)?;
    let staged = entries(staged)?;
    let live = entries(live)?;
    let old = by_id(&original)?;
    let new = by_id(&staged)?;
    let current = by_id(&live)?;
    let touched: BTreeSet<_> = old
        .keys()
        .chain(new.keys())
        .copied()
        .filter(|id| old.get(id) != new.get(id))
        .collect();
    for id in &touched {
        match (old.get(id), current.get(id)) {
            (None, None) => {}
            (Some(previous), Some(candidate)) => {
                let mut expected = (*previous).clone();
                if let Some(value) = candidate.get("LastPlayTime") {
                    expected.set("LastPlayTime", value.clone());
                }
                ensure!(
                    &expected == *candidate,
                    "A selected Steam shortcut changed during preparation. Refresh and try again."
                );
            }
            _ => bail!(
                "A selected Steam shortcut changed during preparation. Refresh and try again."
            ),
        }
    }
    let mut kept = Vec::new();
    for existing in live {
        let id = existing.appid();
        if touched.contains(&id) {
            if let Some(replacement) = new.get(&id) {
                let mut row = (*replacement).clone();
                if let Some(value) = existing.get("LastPlayTime") {
                    row.set("LastPlayTime", value.clone());
                }
                kept.push(row);
            }
        } else {
            kept.push(existing);
        }
    }
    for row in staged
        .into_iter()
        .filter(|row| !old.contains_key(&row.appid()))
    {
        let key = super::entry_key(&row);
        ensure!(!kept.iter().any(|other| super::entry_key(other) == key),
            "A Steam shortcut for those launch options appeared during preparation. Refresh and try again.");
        kept.push(row);
    }
    dump(&kept)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn matches_the_python_fixture() {
        let fixture = include_bytes!("../../../test/fixtures/shortcuts-2entries.vdf");
        let expected = [
            entry(
                "My Game",
                r#""C:\Games\My Game\game.exe""#,
                r"C:\Games\My Game",
                "",
                Some("SGDB Manager"),
            ),
            entry(
                "Second",
                r#""D:\G\Second\second.exe""#,
                r"D:\G\Second",
                "",
                None,
            ),
        ];
        assert_eq!(entries(fixture).unwrap(), expected);
        assert_eq!(dump(&expected).unwrap(), fixture);
    }

    #[test]
    fn keeps_unrelated_changes_when_steam_shuts_down() -> Result<()> {
        let first = entry("Keep", r#""C:\Keep.exe""#, "", "", None);
        let removed = entry("Remove", r#""C:\Remove.exe""#, "", "", Some("Shammes"));
        let added = entry("Add", r#""C:\Add.exe""#, "", "", Some("Shammes"));
        let mut recent = removed.clone();
        recent.set("LastPlayTime", Field::Int(17));
        let mut changed_first = first.clone();
        changed_first.set_text("icon", "changed.ico");
        let old = dump(&[first.clone(), removed.clone()])?;
        let staged = dump(&[first, added.clone()])?;
        let latest = dump(&[changed_first.clone(), recent.clone()])?;
        assert_eq!(
            entries(&rebase(&old, &staged, &latest)?)?,
            [changed_first.clone(), added]
        );
        recent.set_text("LaunchOptions", "changed");
        assert!(rebase(&old, &staged, &dump(&[changed_first, recent])?).is_err());
        Ok(())
    }
}
