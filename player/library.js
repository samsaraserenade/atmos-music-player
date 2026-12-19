/**
 * js/library.js
 * ─────────────────────────────────────────────────────────────────────────────
 * Music library: folder scanning via Electron's Node fs bridge,
 * ID3 metadata extraction via jsmediatags, album management, and library UI.
 *
 * Folders are persisted as absolute paths in localStorage. On every launch
 * the app re-scans them automatically — no user interaction required.
 * ─────────────────────────────────────────────────────────────────────────────
 */

import { state }             from './state.js';
import { saveLibraryMeta }   from './persist.js';

const $ = id => document.getElementById(id);

// ── Module state ──────────────────────────────────────────────────────────────

/** Map from fileKey → absolute file path, rebuilt on every scan. */
const _electronFiles = new Map();

/** Persisted folder list: [{ name: string, path: string }] */
let _electronFolders = [];

const ELECTRON_FOLDERS_KEY = 'samsara_electron_folders';

function _loadElectronFolders() {
  try {
    const raw = localStorage.getItem(ELECTRON_FOLDERS_KEY);
    return raw ? JSON.parse(raw) : [];
  } catch (_e) { return []; }
}

function _saveElectronFolders() {
  try {
    localStorage.setItem(ELECTRON_FOLDERS_KEY, JSON.stringify(_electronFolders));
  } catch (_e) {}
}

// ── Helpers ───────────────────────────────────────────────────────────────────

// Strip featured/ft/feat suffixes so "Artist feat. X" and "Artist" share one key
function _stripFeat(str) {
  return str
    .replace(/\s*[;,]\s*.+$/,          '')   // "Artist; Collab" → "Artist"
    .replace(/\s+(feat|ft|featuring)\.?\s+.+$/i, '')  // "Artist feat. X"
    .trim();
}

// Normalize for grouping: lowercase + collapse whitespace
function _norm(str) {
  return str.trim().toLowerCase().replace(/\s+/g, ' ');
}

/**
 * Generate a stable album key.
 * Groups by: normalised(albumArtist || artist) + album name.
 * albumArtist (ID3 TPE2) is preferred so compilations / featured tracks
 * don't split into multiple album entries.
 */
export function albumKey(trackArtist, album, albumArtist) {
  const groupArtist = _norm(_stripFeat(albumArtist || trackArtist || 'Unknown Artist'));
  const groupAlbum  = _norm(album || 'Unknown Album');
  return groupArtist + '|||' + groupAlbum;
}

function picToDataUrl(picture) {
  if (!picture?.data) return Promise.resolve(null);
  return new Promise(resolve => {
    try {
      const bytes = new Uint8Array(picture.data);
      let bin = '';
      for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
      const fullDataUrl = `data:${picture.format};base64,${btoa(bin)}`;

      const img = new Image();
      img.onload = () => {
        try {
          const SIZE = 200;
          const c = document.createElement('canvas');
          c.width = SIZE; c.height = SIZE;
          c.getContext('2d').drawImage(img, 0, 0, SIZE, SIZE);
          resolve(c.toDataURL('image/jpeg', 0.82));
        } catch (_e) { resolve(fullDataUrl); }
      };
      img.onerror = () => resolve(fullDataUrl);
      img.src = fullDataUrl;
    } catch (_e) { resolve(null); }
  });
}

/**
 * Normalise the raw jsmediatags output into a flat object we can rely on.
 * jsmediatags exposes its shorthand keys (title, artist, album…) plus the raw
 * ID3 frames by their 4-char frame ID.  TPE2 (Album Artist) is only available
 * via the raw frame ID — it has no shorthand alias.
 */
function _normaliseTags(raw) {
  // TPE2 frame value may be a plain string or an object with a .data property
  const tpe2 = raw.TPE2;
  const albumArtist = typeof tpe2 === 'string'
    ? tpe2
    : (tpe2?.data ?? tpe2?.v ?? raw.band ?? raw.album_artist ?? '');

  return { ...raw, albumArtist };
}

/** The year an album's tags give (ID3 TYER/TDRC, MP4 ©day, Vorbis DATE), or null. */
function _yearOf(tags) {
  const pick = v => (v && typeof v === 'object') ? (v.data ?? v.v ?? '') : v;
  for (const v of [tags.year, tags.TDRC, tags.TYER, tags.TDOR, tags.date, tags.DATE, tags['©day']]) {
    const m = String(pick(v) ?? '').match(/\b(1[89]\d\d|20\d\d)\b/);
    if (m) return Number(m[1]);
  }
  return null;
}

// ID3v1's numbered genres (ID3v2 often writes "(17)" for them)
const _ID3_GENRES = ['Blues','Classic Rock','Country','Dance','Disco','Funk','Grunge','Hip-Hop','Jazz','Metal','New Age','Oldies','Other','Pop','R&B','Rap','Reggae','Rock','Techno','Industrial','Alternative','Ska','Death Metal','Pranks','Soundtrack','Euro-Techno','Ambient','Trip-Hop','Vocal','Jazz+Funk','Fusion','Trance','Classical','Instrumental','Acid','House','Game','Sound Clip','Gospel','Noise','Alternative Rock','Bass','Soul','Punk','Space','Meditative','Instrumental Pop','Instrumental Rock','Ethnic','Gothic','Darkwave','Techno-Industrial','Electronic','Pop-Folk','Eurodance','Dream','Southern Rock','Comedy','Cult','Gangsta','Top 40','Christian Rap','Pop/Funk','Jungle','Native American','Cabaret','New Wave','Psychedelic','Rave','Showtunes','Trailer','Lo-Fi','Tribal','Acid Punk','Acid Jazz','Polka','Retro','Musical','Rock & Roll','Hard Rock'];
/** An album's genre from its tags (the first one when several), tidied, or null. */
function _genreOf(tags) {
  const pick = v => (v && typeof v === 'object') ? (v.data ?? v.v ?? '') : v;
  let g = String(pick(tags.genre ?? tags.TCON ?? tags.GENRE ?? tags['©gen'] ?? '') || '').trim();
  if (!g) return null;
  const num = g.match(/^\(?(\d{1,3})\)?/);
  if (num && /^\(?\d{1,3}\)?$/.test(g)) g = _ID3_GENRES[Number(num[1])] || '';
  g = g.replace(/^\(\d{1,3}\)\s*/, '').split(/\s*[;/\\|,]\s*|\u0000/)[0].trim();
  if (!g) return null;
  return g.replace(/\b\w/g, c => c.toUpperCase());
}

/** A song's tags as Music reads them (for the editor's fields): title, artist, album, albumArtist, year, genre, track. */
export async function tagsOf(trackKey) {
  const path = getFilePath(trackKey);
  if (!path) return null;
  const t = await readTags(path);
  const out = {
    title: t.title || '', artist: t.artist || '', album: t.album || '', albumArtist: t.albumArtist || '',
    year: _yearOf(t) || '', genre: _genreOf(t) || '', track: parseInt(String(t.track || '').split('/')[0]) || '',
  };
  // A FLAC's date isn't read by jsmediatags: the file side's tag library reads it
  if ((!out.year || !out.genre) && window.electronFS?.facts) {
    const [f] = await window.electronFS.facts([path]).catch(() => [null]);
    if (f?.year && !out.year) out.year = f.year;
    if (f?.genre && !out.genre) out.genre = f.genre;
  }
  return out;
}
/** The full-size cover kept for `cacheKey`, let go (it was just replaced). */
export function forgetFullCover(cacheKey) {
  const url = _fullCovers.get(cacheKey);
  if (url) URL.revokeObjectURL(url);
  _fullCovers.delete(cacheKey);
}

// jsmediatags reads ID3 (MP3), MP4 (M4A, AAC) and FLAC; OGG, Opus, WAV and WebM go to taglib
const _JSMT = /\.(mp3|m4a|m4b|mp4|aac|flac)$/i;
async function _taglibTags(filePath) {
  if (!window.electronFS?.tags) return null;
  const [t] = await window.electronFS.tags([filePath]).catch(() => [null]);
  return t;
}

async function readTags(filePath) {
  if (!_JSMT.test(filePath)) return (await _taglibTags(filePath)) || {};
  const tags = await _readJsmt(filePath);
  if (tags.title || tags.album) return tags;
  return (await _taglibTags(filePath)) || tags;
}

async function _readJsmt(filePath) {
  if (typeof window.jsmediatags === 'undefined') return {};

  // Preferred path: ask the main process to read the raw bytes via IPC, then
  // feed jsmediatags a Blob. This sidesteps Chromium's file:// XHR restrictions
  // entirely and works reliably regardless of Electron security settings.
  if (window.electronFS?.readFileBytes) {
    try {
      const read = bytes => new Promise(resolve => {
        window.jsmediatags.read(new Blob([bytes]), {
          onSuccess: tag => resolve(_normaliseTags(tag.tags || {})),
          onError:   ()  => resolve(null),
        });
      });
      // The tags are near the start of most files: the first 4 MB, and the whole file only if they weren't there
      const head = await window.electronFS.readFileBytes(filePath, 4 * 1024 * 1024);
      if (head && head.byteLength > 0) {
        const tags = await read(head);
        if (tags && (tags.title || tags.album)) return tags;
        const whole = await window.electronFS.readFileBytes(filePath);
        return (await read(whole)) || {};
      }
    } catch (_e) { /* fall through to URL fallback */ }
  }

  // Fallback: direct file:// URL (requires allow-file-access-from-files flag in main.js)
  const fileUrl = window.electronFS?.toFileUrl(filePath);
  if (!fileUrl) return {};
  return new Promise(resolve => {
    window.jsmediatags.read(fileUrl, {
      onSuccess: tag => resolve(_normaliseTags(tag.tags || {})),
      onError:   ()  => resolve({}),
    });
  });
}

// ── Directory scanning ────────────────────────────────────────────────────────

/**
 * Walk a folder via the Electron fs bridge, populate _electronFiles,
 * and return an array of { key, fileUrl } entries ready for tag extraction.
 */
async function _scanElectronFolder(folderPath, folderName) {
  const found = await window.electronFS.walkDir(folderPath);
  for (const key of [..._electronFiles.keys()]) if (key.startsWith(folderName + '/')) _electronFiles.delete(key);
  return found.map(file => {
    const fp = typeof file === 'string' ? file : file.path;
    const rel = fp.slice(folderPath.length).replace(/^[/\\]/, '').replace(/\\/g, '/');
    const key = folderName + '/' + rel;
    _electronFiles.set(key, fp);
    const sig = typeof file === 'string' ? '' : `${file.size}:${file.modified}`;
    return { key, filePath: fp, sig, modified: file.modified || 0 };
  });
}

// ── Metadata extraction ───────────────────────────────────────────────────────

const BATCH_SIZE = 8;

/**
 * Merge split compilation entries in-place.
 * When a compilation's TPE2 tags contain per-track artists instead of a
 * single album-level value, each track ends up with a unique album key.
 * This pass detects entries that share the same normalised album name and
 * collapses them into one "Various Artists" entry.
 * Exported so app.js can run it against the loaded cache on startup too.
 */
export function mergeCompilations(albumMap) {
  const byAlbumName = {};
  Object.entries(albumMap).forEach(([k, alb]) => {
    const n = _norm(alb.album);
    if (!byAlbumName[n]) byAlbumName[n] = [];
    byAlbumName[n].push(k);
  });

  Object.values(byAlbumName).forEach(keys => {
    if (keys.length < 2) return;
    keys.sort((a, b) => albumMap[b].tracks.length - albumMap[a].tracks.length);
    const canonical = albumMap[keys[0]];
    canonical.artist = 'Various Artists';
    for (let i = 1; i < keys.length; i++) {
      const dupe = albumMap[keys[i]];
      const existing = new Set(canonical.tracks.map(t => _norm(t.title)));
      dupe.tracks.forEach(t => {
        if (!existing.has(_norm(t.title))) {
          canonical.tracks.push(t);
          existing.add(_norm(t.title));
        }
      });
      if (!canonical.cover && dupe.cover) canonical.cover = dupe.cover;
      delete albumMap[keys[i]];
    }
    canonical.tracks.sort((x, y) => x.num - y.num || x.title.localeCompare(y.title));
  });
}

async function batchProcess(items, fn, onProgress) {
  let done = 0;
  const total = items.length;
  for (let i = 0; i < total; i += BATCH_SIZE) {
    await Promise.all(
      items.slice(i, i + BATCH_SIZE).map(async item => {
        await fn(item);
        onProgress(++done, total);
      })
    );
  }
}

async function buildFromFiles(fileEntries, { quiet = false } = {}) {
  const total    = fileEntries.length;
  const albumMap = {};

  if (!quiet || total > 20) { setLibStatus(`Reading 0 of ${total}…`); setLibProgress(0); }

  await batchProcess(
    fileEntries,
    async ({ key, filePath, sig = '', added }) => {
      const tags   = await readTags(filePath);
      const artist      = tags.artist      || 'Unknown Artist';
      const albumArtist = tags.albumArtist || '';  // TPE2 — normalised by _normaliseTags()
      const album       = tags.album       || 'Unknown Album';
      const title       = tags.title       || key.split('/').pop().replace(/\.[^/.]+$/, '');
      const num         = parseInt(String(tags.track || '0').split('/')[0]) || 0;
      const year        = _yearOf(tags);
      const genre       = _genreOf(tags);
      const cover       = tags.picture ? await picToDataUrl(tags.picture) : null;
      const k           = albumKey(artist, album, albumArtist);

      // Display artist: prefer albumArtist so the card shows "Parcels" not "Parcels; Dean Dawson"
      const displayArtist = albumArtist
        ? _stripFeat(albumArtist) || albumArtist
        : artist;

      if (!albumMap[k]) albumMap[k] = { album, artist: displayArtist, cover: null, tracks: [] };
      if (!albumMap[k].cover && cover) albumMap[k].cover = cover;
      if (albumMap[k].year == null && year) albumMap[k].year = year;
      if (!('year' in albumMap[k])) albumMap[k].year = year;
      if (albumMap[k].genre == null && genre) albumMap[k].genre = genre;
      if (!('genre' in albumMap[k])) albumMap[k].genre = genre;
      albumMap[k].tracks.push({ title, num, key, sig, added: added || Date.now() });
    },
    (done, tot) => {
      if (quiet && tot <= 20) return;
      setLibStatus(`Reading ${done} of ${tot}…`);
      setLibProgress(done / tot);
    }
  );

  Object.values(albumMap).forEach(a =>
    a.tracks.sort((x, y) => x.num - y.num || x.title.localeCompare(y.title))
  );

  // Into the library: an album already there gains the songs (it isn't replaced)
  const albums = state.library.albums;
  for (const [k, a] of Object.entries(albumMap)) {
    const have = albums[k];
    if (!have) { albums[k] = a; continue; }
    const keys = new Set(have.tracks.map(t => t.key));
    for (const t of a.tracks) if (!keys.has(t.key)) have.tracks.push(t);
    if (!have.cover && a.cover) have.cover = a.cover;
    if (!have.year && a.year) have.year = a.year;
    if (!have.genre && a.genre) have.genre = a.genre;
    have.tracks.sort((x, y) => x.num - y.num || x.title.localeCompare(y.title));
  }
  mergeCompilations(albums);
  setLibProgress(0);

  saveLibraryMeta(state.library.albums, state.library.folders);
  renderLibraryMenu();
  if (typeof window._onLibraryUpdate === 'function') window._onLibraryUpdate();
  void fillFromFiles();  // FLACs' years and genres, which jsmediatags misses
}

// ── Add / remove folders ──────────────────────────────────────────────────────

export async function addFolder() {
  // Preload not injected yet — poll up to 2s for contextBridge to be ready
  if (!window.electronFS) {
    await new Promise((resolve, reject) => {
      let attempts = 0;
      const interval = setInterval(() => {
        attempts++;
        if (window.electronFS) { clearInterval(interval); resolve(); }
        else if (attempts > 20) { clearInterval(interval); reject(); }
      }, 100);
    }).catch(() => {
      setLibStatus('Preload not loaded — check preload.js path in main.js.', true);
    });
    if (!window.electronFS) return;
  }

  let folderPath;
  try {
    folderPath = await window.electronFS.showFolderDialog();
  } catch (err) {
    setLibStatus('Dialog error: ' + (err?.message || String(err)), true);
    return;
  }
  if (!folderPath) return; // user cancelled

  const folderName = folderPath.replace(/\\/g, '/').split('/').pop();

  if (_electronFolders.find(f => f.path === folderPath)) {
    setLibStatus(`"${folderName}" is already in your library.`);
    return;
  }

  _electronFolders.push({ name: folderName, path: folderPath });
  if (!state.library.folders.find(f => f.name === folderName))
    state.library.folders.push({ name: folderName });

  _saveElectronFolders();
  renderLibraryMenu();

  try {
    const fileEntries = await _scanElectronFolder(folderPath, folderName);
    if (!fileEntries.length) {
      setLibStatus('No audio files found in that folder.');
      saveLibraryMeta(state.library.albums, state.library.folders);
      return;
    }
    await buildFromFiles(fileEntries);
    _said(`${fileEntries.length} song${fileEntries.length === 1 ? '' : 's'} added`);
  } catch (err) {
    setLibStatus('Couldn’t read that folder: ' + (err?.message || 'unknown error'), true);
  }
}

export async function removeFolder(name) {
  // Remove tracks belonging to this folder from the album map
  Object.keys(state.library.albums).forEach(k => {
    const alb = state.library.albums[k];
    alb.tracks = alb.tracks.filter(t => !t.key.startsWith(name + '/'));
    if (!alb.tracks.length) delete state.library.albums[k];
  });

  // Remove from persisted folder list and file map (and Atmos no longer gives Music the folder)
  for (const f of _electronFolders) if (f.name === name) window.electronFS.forgetFolder?.(f.path);
  _electronFolders = _electronFolders.filter(f => f.name !== name);
  _saveElectronFolders();
  for (const key of _electronFiles.keys()) {
    if (key.startsWith(name + '/')) _electronFiles.delete(key);
  }

  state.library.folders = state.library.folders.filter(f => f.name !== name);
  saveLibraryMeta(state.library.albums, state.library.folders);
  renderLibraryMenu();
  if (typeof window._onLibraryUpdate === 'function') window._onLibraryUpdate();
}

// ── File resolution (for playback) ───────────────────────────────────────────

/** Returns a file:// URL for the given fileKey, or null if not found. */
export function resolveFile(fileKey) {
  const filePath = _electronFiles.get(fileKey);
  return filePath ? window.electronFS.toFileUrl(filePath) : null;
}

/** Returns the absolute OS path for a fileKey (for shell operations). */
export function getFilePath(fileKey) {
  return _electronFiles.get(fileKey) || null;
}

// ── Startup reconnect ─────────────────────────────────────────────────────────

/**
 * Called once on launch. Loads saved folder paths from localStorage, rebuilds
 * _electronFiles by walking each folder, then refreshes the UI.
 * No user interaction needed — Electron always has direct fs access.
 */
export async function reconnectFolders() {
  _electronFolders = _loadElectronFolders();

  // Only the folders Atmos still gives Music (one forgotten in Settings, or kept from before 0.17, when Music read
  // them itself, is dropped: + gives it again).
  if (_electronFolders.length && window.electronFS?.givenFolders) {
    const listed = await window.electronFS.givenFolders().catch(() => null);  // unknown (an older Atmos): keep them all
    if (listed) {
      const given = new Set(listed);
      const kept = _electronFolders.filter(f => given.has(f.path));
      if (kept.length !== _electronFolders.length) { _electronFolders = kept; _saveElectronFolders(); }
    }
  }

  if (!_electronFolders.length) return;

  // Ensure state.library.folders reflects what's on disk
  for (const { name } of _electronFolders) {
    if (!state.library.folders.find(f => f.name === name))
      state.library.folders.push({ name });
  }

  // Back once every song is found (playable); new ones are read after, in the background
  const run = refreshLibrary({ quiet: true });
  await Promise.race([_walked, run]);
}

// ── Refresh: only what changed ───────────────────────────────────────────────

let _refreshing = null;
let _refreshedAt = 0;
let _walkedNow;
const _walked = new Promise(resolve => { _walkedNow = resolve; });
const _refreshListeners = new Set();
/** Called with true while a refresh runs, false when it ends (the refresh button turns). */
export function onRefreshing(fn) { _refreshListeners.add(fn); }

/**
 * Walk every folder and bring the library in line with it: songs that are new
 * or whose size or time changed are read; songs gone are dropped. Nothing else
 * is read again. A folder that can't be read (a drive not plugged in) keeps its
 * songs. One at a time; a call while one runs joins it.
 */
export function refreshLibrary(options = {}) {
  if (_refreshing) return _refreshing;
  _refreshListeners.forEach(fn => fn(true));
  _refreshing = _refresh(options).finally(() => {
    _refreshing = null;
    _refreshedAt = Date.now();
    _refreshListeners.forEach(fn => fn(false));
  });
  return _refreshing;
}

async function _refresh({ quiet = false } = {}) {
  if (!_electronFolders.length) { if (!quiet) _said('No folders yet'); return; }
  const found = new Map();
  const unread = new Set();
  await Promise.all(_electronFolders.map(async ({ name, path: folderPath }) => {
    try { for (const e of await _scanElectronFolder(folderPath, name)) found.set(e.key, e); }
    catch { unread.add(name); }
  }));

  const albums = state.library.albums;
  const known = new Map();
  for (const alb of Object.values(albums)) for (const t of alb.tracks) known.set(t.key, t);

  const toRead = [];
  let filled = false;
  for (const [key, e] of found) {
    const t = known.get(key);
    if (!t) toRead.push(e);
    else if (!t.sig || !e.sig) {  // read before sizes were kept: taken as it is
      if (e.sig && t.sig !== e.sig) { t.sig = e.sig; filled = true; }
      if (!t.added && e.modified) { t.added = e.modified; filled = true; }
    } else if (t.sig !== e.sig) toRead.push({ ...e, added: t.added });
  }
  const again = new Set(toRead.map(e => e.key));
  let gone = 0;
  for (const [k, alb] of Object.entries(albums)) {
    const before = alb.tracks.length;
    alb.tracks = alb.tracks.filter(t => {
      if (again.has(t.key)) return false;
      if (found.has(t.key) || unread.has(t.key.split('/')[0])) return true;
      gone++;
      return false;
    });
    if (alb.tracks.length !== before && !alb.tracks.length) delete albums[k];
  }

  // The first walk: every song found is playable now, before new ones are read
  if (!_refreshedAt && typeof window._onLibraryUpdate === 'function') window._onLibraryUpdate();
  _walkedNow();

  const added = toRead.filter(e => !known.has(e.key)).length;
  const changed = toRead.length - added;
  if (toRead.length) await buildFromFiles(toRead, { quiet });
  else if (gone || filled) {
    saveLibraryMeta(albums, state.library.folders);
    renderLibraryMenu();
    if (typeof window._onLibraryUpdate === 'function') window._onLibraryUpdate();
  }

  const words = [];
  if (added) words.push(`${added} new`);
  if (changed) words.push(`${changed} changed`);
  if (gone) words.push(`${gone} gone`);
  if (unread.size) words.push(`${[...unread].join(', ')} not found`);
  if (words.length) _said(words.join(' · '), unread.size > 0 && !added && !changed && !gone);
  else if (!quiet) _said('Up to date');
}

/**
 * Songs Music wrote itself (the tag editor): their new size and time kept, so the next refresh doesn't read them
 * again as changed (the library already has what was written).
 */
export async function noteWritten(keys) {
  if (!window.electronFS?.statFile) return;
  const byKey = new Map();
  for (const alb of Object.values(state.library.albums)) for (const t of alb.tracks) byKey.set(t.key, t);
  await Promise.all(keys.map(async key => {
    const t = byKey.get(key), p = getFilePath(key);
    if (!t || !p) return;
    try { const s = await window.electronFS.statFile(p); t.sig = `${s.size}:${s.modified}`; } catch {}
  }));
  saveLibraryMeta(state.library.albums, state.library.folders);
}

// Back to Music after a while away: look again (songs added in Files show up by themselves)
const _AGAIN_MS = 30_000;
function _lookAgain() {
  if (document.visibilityState === 'visible' && _electronFolders.length && Date.now() - _refreshedAt > _AGAIN_MS) void refreshLibrary({ quiet: true });
}
window.addEventListener('focus', _lookAgain);
document.addEventListener('visibilitychange', _lookAgain);

/** A word in the folders row for a few seconds. */
let _saidTimer = null;
function _said(msg, isErr = false) {
  setLibStatus(msg, isErr);
  clearTimeout(_saidTimer);
  _saidTimer = setTimeout(() => setLibStatus(''), 3500);
}

// ── Public getters ────────────────────────────────────────────────────────────

export function getAlbums() {
  return Object.entries(state.library.albums)
    .map(([key, val]) => ({ key, ...val }))
    .sort((a, b) =>
      (_norm(a.artist) + _norm(a.album)).localeCompare(_norm(b.artist) + _norm(b.album))
    );
}

/**
 * Albums scanned before years were kept (7 Dec) have none: read one song of
 * each such album for it, in the background, and save. The grid stays.
 */
/** Albums still without a year or genre (FLACs, mostly): asked of the file side's tag library, once each. */
async function fillFromFiles() {
  if (!window.electronFS?.facts) return;
  const missing = Object.values(state.library.albums).filter(a => (!a.year || !a.genre) && !a.factsRead && a.tracks?.length);
  if (!missing.length) return;
  for (let i = 0; i < missing.length; i += 50) {
    const part = missing.slice(i, i + 50);
    let facts;
    try { facts = await window.electronFS.facts(part.map(a => getFilePath(a.tracks[0].key))); } catch { return; }  // the file side predates it: next start
    part.forEach((a, j) => {
      if (!a.year && facts[j]?.year) a.year = facts[j].year;
      if (!a.genre && facts[j]?.genre) a.genre = _genreOf({ genre: facts[j].genre });
      a.factsRead = true;
    });
  }
  saveLibraryMeta(state.library.albums, state.library.folders);
  if (typeof window._onLibraryUpdate === 'function') window._onLibraryUpdate();
}

export async function fillYears() {
  // Years (7 Dec) and genres (7 Dec, for sorting): read for albums scanned before they were kept
  const missing = Object.values(state.library.albums).filter(a => (!('year' in a) || !('genre' in a)) && a.tracks?.length);
  if (!missing.length) return fillFromFiles();
  await batchProcess(missing, async alb => {
    let year = null, genre = null;
    for (const t of alb.tracks.slice(0, 2)) {
      const path = getFilePath(t.key);
      if (!path) continue;
      const tags = await readTags(path);
      year ??= _yearOf(tags);
      genre ??= _genreOf(tags);
      if (year && genre) break;
    }
    alb.year = year;
    alb.genre = genre;
  }, () => {});
  await fillFromFiles();
  saveLibraryMeta(state.library.albums, state.library.folders);
  if (typeof window._onLibraryUpdate === 'function') window._onLibraryUpdate();
}

/**
 * A song's own picture at full size (the library keeps 200 px thumbnails), as a
 * blob URL, or null. The last few are kept; older ones are let go.
 */
const _fullCovers = new Map();
export async function fullCover(trackKey, cacheKey = trackKey) {
  if (_fullCovers.has(cacheKey)) return _fullCovers.get(cacheKey);
  const path = getFilePath(trackKey);
  if (!path) return null;
  const pic = (await readTags(path))?.picture;
  const url = pic?.data ? URL.createObjectURL(new Blob([new Uint8Array(pic.data)], { type: pic.format || 'image/jpeg' })) : null;
  _fullCovers.set(cacheKey, url);
  while (_fullCovers.size > 4) {
    const [oldKey, oldUrl] = _fullCovers.entries().next().value;
    _fullCovers.delete(oldKey);
    if (oldUrl) URL.revokeObjectURL(oldUrl);
  }
  return url;
}

export function hasLibrary() {
  return Object.keys(state.library.albums).length > 0;
}

// ── Menu UI ───────────────────────────────────────────────────────────────────

function setLibStatus(msg, isErr = false) {
  const el = $('lib-status');
  if (!el) return;
  el.textContent = msg;
  el.className   = 'lib-status' + (isErr ? ' err' : '');
}

function setLibProgress(pct) {
  const bar  = $('lib-progress-bar');
  const fill = $('lib-progress-fill');
  if (!bar || !fill) return;
  if (pct <= 0) {
    bar.style.opacity = '0';
    fill.style.width  = '0%';
  } else {
    bar.style.opacity = '1';
    fill.style.width  = Math.round(pct * 100) + '%';
  }
}

export function renderLibraryMenu() {
  const list = $('lib-folder-list');
  if (!list) return;
  list.innerHTML = '';

  state.library.folders.forEach(({ name }) => {
    // Count tracks belonging to this folder across all albums
    let trackCount = 0;
    Object.values(state.library.albums).forEach(alb => {
      alb.tracks.forEach(t => {
        if (t.key.startsWith(name + '/')) trackCount++;
      });
    });
    const countText = trackCount > 0 ? String(trackCount) : '—';  // songs in it (the sidebar is narrow)

    const row = document.createElement('div');
    row.className = 'lib-folder-row';
    row.innerHTML =
      `<svg class="lib-folder-ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5">` +
        `<path d="M3 7a2 2 0 012-2h4l2 2h8a2 2 0 012 2v8a2 2 0 01-2 2H5a2 2 0 01-2-2V7z"/>` +
      `</svg>` +
      `<span class="lib-folder-name">${name}</span>` +
      `<span class="lib-folder-count" title="${trackCount} song${trackCount === 1 ? '' : 's'}">${countText}</span>` +
      `<button class="lib-rm-btn" data-name="${name}" title="Remove folder">✕</button>`;

    row.querySelector('.lib-rm-btn').addEventListener('click', e => {
      e.stopPropagation();
      removeFolder(name);
    });
    list.appendChild(row);
  });

  const empty = $('lib-empty-hint');
  if (empty) empty.style.display = state.library.folders.length ? 'none' : '';
}

// ── Event wiring ──────────────────────────────────────────────────────────────

$('lib-add-btn')?.addEventListener('click', e => { e.stopPropagation(); addFolder(); });

$('lib-rescan-btn').addEventListener('click', e => { e.stopPropagation(); e.shiftKey ? rescanLibrary() : refreshLibrary(); });

/**
 * Wipe all saved album metadata and re-read every tag from disk.
 * This is the correct fix when the grouping logic changes and the IndexedDB
 * cache contains stale / incorrectly-split album entries.
 */
export async function rescanLibrary() {
  if (!_electronFolders.length) {
    setLibStatus('No folders to rescan.'); return;
  }

  // When each song was added is kept; everything else is read again
  const addedAt = new Map();
  for (const alb of Object.values(state.library.albums)) for (const t of alb.tracks) if (t.added) addedAt.set(t.key, t.added);
  state.library.albums = {};
  saveLibraryMeta({}, state.library.folders);

  setLibStatus('Clearing cache…');

  // Collect every file across all folders
  const allEntries = [];
  for (const { name, path: folderPath } of _electronFolders) {
    try {
      const entries = await _scanElectronFolder(folderPath, name);
      allEntries.push(...entries.map(e => ({ ...e, added: addedAt.get(e.key) || e.modified || undefined })));
    } catch (err) {
      setLibStatus('Scan error: ' + (err?.message || 'unknown'), true);
      return;
    }
  }

  if (!allEntries.length) {
    setLibStatus('No audio files found.'); return;
  }

  await buildFromFiles(allEntries);
  _said(`${allEntries.length} song${allEntries.length === 1 ? '' : 's'} read`);
}
