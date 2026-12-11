'use strict';
const { execFile } = require('node:child_process');
const { createHash, randomUUID } = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');
const { promisify } = require('node:util');

const exec = promisify(execFile);
const positions = { center: 0, stretch: 2, fit: 3, fill: 4 };
const wallpaperInterop = String.raw`
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;

[ComImport, Guid("B92B56A9-8B55-4E14-9A89-0199BBB6F93B")]
[InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
public interface IDesktopWallpaper {
    void SetWallpaper([MarshalAs(UnmanagedType.LPWStr)] string monitor,
                      [MarshalAs(UnmanagedType.LPWStr)] string file);
    void GetWallpaper(IntPtr monitor, out IntPtr wallpaper);
    void GetMonitorDevicePathAt(uint index, out IntPtr monitor);
    void GetMonitorDevicePathCount(out uint count);
    void GetMonitorRECT(IntPtr monitor, IntPtr rect);
    void SetBackgroundColor(uint color);
    void GetBackgroundColor(out uint color);
    void SetPosition(int position);
    void GetPosition(out int position);
}

public static class DesktopWallpaper {
    public static void Set(string file, int position) {
        var type = Type.GetTypeFromCLSID(new Guid("C2CF3110-460E-4FC1-B9D0-8A1C0C9CC4BD"));
        var wallpaper = (IDesktopWallpaper)Activator.CreateInstance(type);
        try {
            int previous;
            wallpaper.GetPosition(out previous);
            wallpaper.SetPosition(position);
            try { wallpaper.SetWallpaper(null, file); }
            catch {
                wallpaper.SetPosition(previous);
                throw;
            }
        } finally { Marshal.ReleaseComObject(wallpaper); }
    }
}
'@
`;

async function setWallpaper(folder, bytes, fit = 'fill') {
  if (process.platform !== 'win32') throw new Error('Desktop backgrounds are available on Windows.');
  if (!Object.hasOwn(positions, fit)) throw new Error('Invalid desktop background fit.');
  const hash = createHash('sha256').update(bytes).digest('hex').slice(0, 16);
  const file = path.join(folder, `Artwork-${hash}.${bytes[0] === 0x89 ? 'png' : 'jpg'}`);
  await fs.mkdir(folder, { recursive: true });
  const existing = await fs.stat(file).catch(error => {
    if (error.code !== 'ENOENT') throw error;
  });
  if (existing?.size !== bytes.length) {
    const temporary = `${file}.${randomUUID()}.tmp`;
    try {
      await fs.writeFile(temporary, bytes, { flag: 'wx' });
      await fs.rename(temporary, file);
    } finally {
      await fs.rm(temporary, { force: true }).catch(() => {});
    }
  }
  await exec('powershell.exe', ['-NoProfile', '-NonInteractive', '-STA', '-Command',
    `$ErrorActionPreference = 'Stop'\n${wallpaperInterop}\n[DesktopWallpaper]::Set($env:SHAMMES_WALLPAPER, ${positions[fit]})`], {
    env: { ...process.env, SHAMMES_WALLPAPER: file }, windowsHide: true, timeout: 20000,
  });
}

async function searchWallpapers(query, page, size, display, filters = {}) {
  if (!Number.isSafeInteger(page) || page < 1) throw new Error('Invalid wallpaper page.');
  const url = new URL('https://wallhaven.cc/api/v1/search');
  const purity = filters.purity || ['sfw'];
  const mask = (values, selected) => values.map(value => selected.includes(value) ? '1' : '0').join('');
  const key = purity.includes('nsfw') && filters.key?.trim();
  if (purity.includes('nsfw') && !key) throw new Error('Enter a Wallhaven API key for NSFW wallpapers.');
  url.search = new URLSearchParams({ q: String(query || '').trim().slice(0, 150),
    page, purity: mask(['sfw', 'sketchy', 'nsfw'], purity),
    categories: mask(['general', 'anime', 'people'], filters.category || ['general', 'anime', 'people']),
    sorting: query ? 'relevance' : 'toplist' });
  if (display?.width > 0 && display.height > 0 && ['exact', 'larger'].includes(size)) {
    url.searchParams.set(size === 'exact' ? 'resolutions' : 'atleast', `${display.width}x${display.height}`);
  }
  const response = await fetch(url, { signal: AbortSignal.timeout(15000), redirect: 'error',
    headers: key ? { 'X-API-Key': key } : {} });
  if (response.status === 401) throw new Error('Wallhaven did not accept the API key.');
  if (response.status === 429) throw new Error('Wallhaven is busy. Try again in a minute.');
  if (!response.ok) throw new Error(`Wallhaven returned ${response.status}.`);
  const { data, meta } = await response.json();
  const items = data.filter(item => purity.includes(item.purity) && item.thumbs?.large && item.path)
    .map(item => ({ id: item.id, thumb: item.thumbs.large, url: item.path, width: item.dimension_x, height: item.dimension_y }));
  return { items, more: page < meta.last_page };
}

module.exports = { setWallpaper, searchWallpapers };
