'use strict';
/* Main-process calls exposed to the renderer. */
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('api', {
  appVersion: () => ipcRenderer.invoke('app:version'),
  desktopScan: (force) => ipcRenderer.invoke('desktop:scan', force),
  desktopApply: (rows) => ipcRenderer.invoke('desktop:apply', rows),
  desktopIcon: (file, index) => ipcRenderer.invoke('desktop:icon', file, index),
  desktopPickIcon: () => ipcRenderer.invoke('desktop:pick-icon'),
  // config
  cfgGet: () => ipcRenderer.invoke('cfg:get'),
  cfgSet: (patch) => ipcRenderer.invoke('cfg:set', patch),
  steamDraftsSave: (request) => ipcRenderer.invoke('steam:drafts-save', request),
  // steam
  steamDetect: (hint) => ipcRenderer.invoke('steam:detect', hint),
  steamVerify: (p) => ipcRenderer.invoke('steam:verify', p),
  steamBrowse: () => ipcRenderer.invoke('steam:browse'),
  steamPrune: () => ipcRenderer.invoke('steam:prune'),
  steamRead: () => ipcRenderer.invoke('steam:read'),
  steamGames: () => ipcRenderer.invoke('steam:games'),
  steamPurge: (opts) => ipcRenderer.invoke('steam:purge', opts),
  appWipeData: () => ipcRenderer.invoke('app:wipe-data'),
  steamAdd: (payload) => ipcRenderer.invoke('steam:add', payload),
  steamRemove: (rows) => ipcRenderer.invoke('steam:remove', rows),
  // folders / files / shell
  foldersBrowse: () => ipcRenderer.invoke('folders:browse'),
  filesPickExe: (dir) => ipcRenderer.invoke('files:pick-exe', dir),
  filesPickImage: () => ipcRenderer.invoke('files:pick-image'),
  shellOpen: (p) => ipcRenderer.invoke('shell:open', p),
  openUrl: (url) => ipcRenderer.invoke('util:open-url', url),
  checkUpdate: () => ipcRenderer.invoke('util:check-update'),
  downloadUpdate: () => ipcRenderer.invoke('util:download-update'),
  installUpdate: () => ipcRenderer.invoke('util:install-update'),
  onUpdateProgress: (fn) => ipcRenderer.on('update:progress', (_event, percent) => fn(percent)),
  // sgdb
  keyValidate: (key) => ipcRenderer.invoke('key:validate', key),
  sgdbSearch: (q) => ipcRenderer.invoke('sgdb:search', q),
  steamArtworkSearch: (q) => ipcRenderer.invoke('steam:artwork-search', q),
  sgdbBySteam: (appid) => ipcRenderer.invoke('sgdb:by-steam', appid),
  resolveName: (name) => ipcRenderer.invoke('resolve:name', name),
  artList: (req) => ipcRenderer.invoke('art:list', req),
  artThumbnail: (file) => ipcRenderer.invoke('art:thumbnail', file),
  artPreviewFile: (file) => ipcRenderer.invoke('art:preview-file', file),
  searchWallpapers: (query, page, size, display, filters) => ipcRenderer.invoke('wallpaper:search', query, page, size, display, filters),
  wallpaperFeaturedGames: () => ipcRenderer.invoke('wallpaper:featured-games'),
  artWallpaperAvailable: () => ipcRenderer.invoke('art:wallpaper-available'),
  artWallpaperSource: (url) => ipcRenderer.invoke('art:wallpaper-source', url),
  artSetWallpaper: (kind, data, fit) => ipcRenderer.invoke('art:set-wallpaper', kind, data, fit),
  artCurrent: (req) => ipcRenderer.invoke('art:current', req),
  artOfficial: (req) => ipcRenderer.invoke('art:official', req),
  artLogoPosition: (row) => ipcRenderer.invoke('art:logo-position', row),
  coverCacheGet: (req) => ipcRenderer.invoke('cover:cache-get', req),
  coverCachePut: (req) => ipcRenderer.invoke('cover:cache-put', req),
  // library ops (progress streams back on 'job:progress')
  scanStart: (req) => ipcRenderer.invoke('scan:start', req),
  findLibraryGames: source => ipcRenderer.invoke('scan:library', source),
  findExecutables: (req) => ipcRenderer.invoke('scan:find-executables', req),
  matchAuto: (req) => ipcRenderer.invoke('match:auto', req),
  artDownload: (req) => ipcRenderer.invoke('art:download', req),
  // progress stream from long jobs
  onProgress: (fn) => ipcRenderer.on('job:progress', (_e, p) => fn(p)),
  // mouse back/forward buttons from the OS
  onNav: (fn) => ipcRenderer.on('nav:cmd', (_e, dir) => fn(dir)),
});
