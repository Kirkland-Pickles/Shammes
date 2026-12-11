# Shammes

Shammes is a Windows app made to customize Steam game artwork using SteamGridDB.

You can also bulk add non-Steam games (with artwork) from your game folders or other launchers, change icons for desktop and Start menu shortcuts, and set game artwork as your Windows wallpaper.

<p align="center">
  <a href="docs/screenshots/steam-library.png"><img src="docs/screenshots/steam-library.png" width="100%" alt="Shammes Steam library with game covers" /></a>
</p>

## Download

[Download Shammes for Windows](https://github.com/Kirkland-Pickles/Shammes/releases/latest)

## How to use

*For games already in Steam*

Your Steam library shows up automatically. Click a game's cover to change its artwork, or its name to manage it.

Add your [SteamGridDB API key](https://www.steamgriddb.com/profile/preferences/api) in **Settings** to browse SteamGridDB. You can use Steam's artwork or your own images without a key.

*For games outside Steam*

Click **Add games** and choose the game's folder. If you have a folder with a bunch of games in it, you can just choose that folder instead.

You can also import games from GOG, Epic Games, EA / Origin, Ubisoft Connect, Amazon Games, itch.io and Playnite. Choose which ones to add in **Review**.

You can change the name, launcher and artwork before adding a game to Steam. Click **Save** for each game, then **Review changes** to apply everything together. If Steam is running, it will close and reopen afterwards.

*For Windows shortcuts*

Switch to **Windows** and choose Desktop, Start menu or both. You can add games the same way here or change the icons for shortcuts you already have.

*For wallpapers*

Use **Wallpaper** to browse Wallhaven and SteamGridDB.

## Undoing changes

Use **Purge** in Settings to undo the changes Shammes made to Steam. Steam's shortcut file is backed up before any changes are made.

Do this before using **Delete app data** if you want the changes undone. Deleting the app data also deletes the record of what Shammes changed.

## Building

Install Node.js LTS and the [Windows prerequisites for Tauri](https://v2.tauri.app/start/prerequisites/) (Rust, C++ Build Tools and WebView2).

Clone this repository, open a terminal in the repository folder and run

```bat
npm ci
npm run build
```

The installer and portable ZIP will be in `dist\`.

## Help

[Open an issue](https://github.com/Kirkland-Pickles/Shammes/issues) for bugs or suggestions.

## Credits

- Game matching and artwork: https://www.steamgriddb.com/
- Wallpapers: https://wallhaven.cc/
- Layout inspiration and artwork-selection flow: https://github.com/SteamGridDB/decky-steamgriddb

