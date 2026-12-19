/**
 * Music as a tag editor (7 Dec): the right-click menus of an album and of a
 * song open with their tags as fields to type into. Enter (or leaving a field
 * changed) writes it into the song files (fs-bridge.js writeTags: changed in
 * memory, read back, then written whole by Atmos); Esc puts it back as it was. An album's cover:
 * click it to choose a picture, or drop one on it.
 *
 *   album   cover · Album · Album artist · Year · Genre   (every song of it)
 *   song    Title · Artist · Track                        (that song)
 *
 * What's written is put into the library at once (the grid, the sidebar and
 * the title row), without a rescan.
 */
import { state } from './state.js';
import { saveLibraryMeta } from './persist.js';
import { getFilePath, tagsOf, forgetFullCover, noteWritten } from './library.js';

const $ = id => document.getElementById(id);
const esc = s => String(s ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const DISC = '<svg viewBox="0 0 48 48" fill="none" stroke="currentColor"><circle cx="24" cy="24" r="17" stroke-width="1.2"/><circle cx="24" cy="24" r="5.5" stroke-width="1.2"/><circle cx="24" cy="24" r="1.1" fill="currentColor" stroke="none"/></svg>';

/** A field: looks like text until hovered or focused. */
function field(name, value, { label, cls = '', numeric = false } = {}) {
  return `<label class="tg-field ${cls}"><span class="tg-label">${label}</span>` +
    `<input class="tg-input" data-tag="${name}" value="${esc(value)}" spellcheck="false" autocomplete="off"${numeric ? ' inputmode="numeric" maxlength="4"' : ''}></label>`;
}

/** Fields in `box` saved by `save(tags)` on Enter or when left changed; Esc reverts. Returns a function setting their values. */
function wire(box, save) {
  const inputs = [...box.querySelectorAll('.tg-input')];
  const was = new Map();
  const commit = async input => {
    const value = input.value.trim();
    if (value === was.get(input)) return;
    const name = input.dataset.tag;
    const tags = { [name]: ['year', 'track'].includes(name) ? (value === '' ? 0 : Number(value)) : value };
    if (['year', 'track'].includes(name) && !Number.isInteger(tags[name])) { input.value = was.get(input); return; }
    was.set(input, value);
    await save(tags);
  };
  for (const input of inputs) {
    input.addEventListener('mousedown', e => e.stopPropagation());
    input.addEventListener('keydown', e => {
      e.stopPropagation();
      if (e.key === 'Enter') { e.preventDefault(); void commit(input); input.blur(); }
      else if (e.key === 'Escape') { e.preventDefault(); input.value = was.get(input) ?? ''; input.blur(); }
    });
    input.addEventListener('blur', () => { void commit(input); });
  }
  return values => {
    for (const input of inputs) {
      const v = values[input.dataset.tag];
      input.value = v ?? '';
      was.set(input, input.value.trim());
    }
  };
}

/** The status line under the fields: saving, saved, or what failed. */
function sayer(el) {
  let timer = null;
  return (text, kind = '') => {
    clearTimeout(timer);
    el.textContent = text;
    el.dataset.kind = kind;
    if (kind === 'ok') timer = setTimeout(() => { el.textContent = ''; el.dataset.kind = ''; }, 1800);
  };
}

/** What a failed save says: Music's file side not yet running the editor (it starts with Atmos) said plainly. */
function saveError(error) {
  const text = String(error?.message || error || '');
  return text.replace(/^Error invoking remote method '[^']*': (Error: )?/, '') || 'Couldn\u2019t save';
}

/** Write `tags` into `keys`' files; said in `say`. Resolves the keys written. */
async function write(keys, tags, say) {
  const files = keys.map(getFilePath).filter(Boolean);
  if (!files.length) { say('These songs aren’t in a folder Music can reach', 'err'); return []; }
  say(files.length > 1 ? `Saving ${files.length} songs…` : 'Saving…');
  let result;
  try { result = await window.electronFS.writeTags(files, tags); } catch (error) { say(saveError(error), 'err'); return []; }
  if (result.failed.length) say(`${result.failed.length} of ${files.length} not saved: ${result.failed[0].error}`, 'err');
  else say('Saved', 'ok');
  const failed = new Set(result.failed.map(f => f.path));
  const done = keys.filter(k => { const p = getFilePath(k); return p && !failed.has(p); });
  await noteWritten(done);
  return done;
}

/** The library brought up to date after a write: saved, and the page redrawn (grid, sidebar, title row). */
function refresh() {
  saveLibraryMeta(state.library.albums, state.library.folders);
  window._onLibraryUpdate?.();
}

// ── The album menu ────────────────────────────────────────────────────────────
let albumNow = null;   // { key, alb } the menu is open on
const albumBox = document.createElement('div');
albumBox.className = 'tg-head tg-album';
albumBox.innerHTML =
  `<button class="tg-cover" type="button" title="Choose a picture, or drop one here"><span class="tg-cover-pic"></span><span class="tg-cover-hint">Change</span></button>` +
  `<div class="tg-fields">` +
    field('album', '', { label: 'Album', cls: 'tg-big' }) +
    field('albumArtist', '', { label: 'Album artist' }) +
    `<div class="tg-row">${field('year', '', { label: 'Year', cls: 'tg-year', numeric: true })}${field('genre', '', { label: 'Genre', cls: 'tg-grow' })}</div>` +
  `</div>` +
  `<div class="tg-status"></div>`;
const sayAlbum = sayer(albumBox.querySelector('.tg-status'));
const setAlbum = wire(albumBox, async tags => {
  const now = albumNow;
  if (!now) return;
  const done = await write(now.alb.tracks.map(t => t.key), tags, sayAlbum);
  if (!done.length) return;
  const alb = state.library.albums[now.key];
  if (!alb) return;
  if ('album' in tags) alb.album = tags.album || 'Unknown Album';
  if ('albumArtist' in tags && tags.albumArtist) alb.artist = tags.albumArtist;
  if ('year' in tags) alb.year = tags.year || null;
  if ('genre' in tags) alb.genre = tags.genre || null;
  for (const p of state.playlist) if (done.includes(p.key)) { if ('album' in tags) p.album = alb.album; if ('albumArtist' in tags && tags.albumArtist) p.artist = alb.artist; }
  refresh();
});

function paintCover(alb) {
  albumBox.querySelector('.tg-cover-pic').innerHTML = alb.cover ? `<img src="${alb.cover}" alt="">` : DISC;
}

/** A picture's bytes made the album's cover: written into every song, then its thumbnail in the library. */
async function setCover(bytes, mime) {
  const now = albumNow;
  if (!now) return;
  const files = now.alb.tracks.map(t => getFilePath(t.key)).filter(Boolean);
  if (!files.length) return sayAlbum('These songs aren’t in a folder Music can reach', 'err');
  sayAlbum(`Saving the cover into ${files.length} song${files.length === 1 ? '' : 's'}…`);
  let result;
  try { result = await window.electronFS.writeCover(files, bytes, mime); } catch (error) { return sayAlbum(saveError(error), 'err'); }
  if (result.failed.length) sayAlbum(`${result.failed.length} of ${files.length} not saved: ${result.failed[0].error}`, 'err');
  else sayAlbum('Cover saved', 'ok');
  if (result.written) {
    const failed = new Set(result.failed.map(f => f.path));
    await noteWritten(now.alb.tracks.map(t => t.key).filter(k => !failed.has(getFilePath(k))));
    const alb = state.library.albums[now.key];
    if (alb) alb.cover = await thumbnail(new Blob([bytes], { type: mime }));
    forgetFullCover(now.key);
    document.querySelector('.np-cover-img')?.removeAttribute('data-track');  // the card reads it again
    if (alb && albumNow?.key === now.key) paintCover(alb);
    refresh();
  }
}

/** A 200 px square of a picture, as the library keeps covers. */
async function thumbnail(blob) {
  const bitmap = await createImageBitmap(blob);
  const c = document.createElement('canvas');
  c.width = c.height = 200;
  const s = Math.min(bitmap.width, bitmap.height);
  c.getContext('2d').drawImage(bitmap, (bitmap.width - s) / 2, (bitmap.height - s) / 2, s, s, 0, 0, 200, 200);
  bitmap.close();
  return c.toDataURL('image/jpeg', 0.86);
}

const coverBtn = albumBox.querySelector('.tg-cover');
coverBtn.addEventListener('mousedown', e => { e.stopPropagation(); e.preventDefault(); });
coverBtn.addEventListener('click', async e => {
  e.stopPropagation();
  let chosen;
  try { chosen = await window.electronFS.chooseImage(); } catch (error) { return sayAlbum(saveError(error), 'err'); }
  if (chosen) await setCover(new Uint8Array(chosen.bytes), chosen.mime);
});
coverBtn.addEventListener('dragover', e => { e.preventDefault(); coverBtn.classList.add('over'); });
coverBtn.addEventListener('dragleave', () => coverBtn.classList.remove('over'));
coverBtn.addEventListener('drop', async e => {
  e.preventDefault();
  coverBtn.classList.remove('over');
  const file = [...(e.dataTransfer?.files || [])].find(f => /^image\/(jpeg|png|webp)$/.test(f.type));
  if (!file) return sayAlbum('Drop a JPEG, PNG or WebP picture', 'err');
  await setCover(new Uint8Array(await file.arrayBuffer()), file.type);
});

/** Called as the album menu opens: its fields filled from the library, then from its first song's own tags. */
export function fillAlbumEditor(alb) {
  const menu = $('alb-ctx-menu');
  if (!menu) return;
  if (albumBox.parentNode !== menu) menu.prepend(albumBox);
  const key = alb.key;
  albumNow = { key, alb };
  sayAlbum('');
  paintCover(alb);
  setAlbum({ album: alb.album, albumArtist: alb.artist, year: alb.year || '', genre: alb.genre || '' });
  const first = alb.tracks?.[0]?.key;
  if (first) tagsOf(first).then(t => {
    if (!t || albumNow?.key !== key || albumBox.contains(document.activeElement)) return;
    setAlbum({ album: t.album || alb.album, albumArtist: t.albumArtist || alb.artist, year: t.year || alb.year || '', genre: t.genre || alb.genre || '' });
  }).catch(() => {});
}

// ── The song menu ─────────────────────────────────────────────────────────────
let trackNow = null;   // the song the menu is open on: { key, title }
const trackBox = document.createElement('div');
trackBox.className = 'tg-head tg-track';
trackBox.innerHTML =
  `<div class="tg-fields">` +
    field('title', '', { label: 'Title', cls: 'tg-big' }) +
    `<div class="tg-row">${field('artist', '', { label: 'Artist', cls: 'tg-grow' })}${field('track', '', { label: 'No.', cls: 'tg-num', numeric: true })}</div>` +
  `</div>` +
  `<div class="tg-status"></div>`;
const sayTrack = sayer(trackBox.querySelector('.tg-status'));
const setTrack = wire(trackBox, async tags => {
  const now = trackNow;
  if (!now?.key) return sayTrack('Only songs in your library can be changed', 'err');
  const done = await write([now.key], tags, sayTrack);
  if (!done.length) return;
  for (const alb of Object.values(state.library.albums)) for (const t of alb.tracks || []) if (t.key === now.key) {
    if ('title' in tags && tags.title) t.title = tags.title;
    if ('track' in tags) t.num = tags.track || 0;
    if ('track' in tags) alb.tracks.sort((x, y) => x.num - y.num || x.title.localeCompare(y.title));
  }
  for (const p of state.playlist) if (p.key === now.key) { if ('title' in tags && tags.title) p.name = tags.title; if ('artist' in tags && tags.artist) p.artist = tags.artist; }
  refresh();
});

/** Called as a song's menu opens: its fields filled at once, then from the song's own tags. */
export function fillTrackEditor(track) {
  const menu = $('trk-ctx-menu');
  if (!menu) return;
  if (trackBox.parentNode !== menu) menu.prepend(trackBox);
  const key = track.key || null;
  trackNow = { key };
  sayTrack('');
  trackBox.classList.toggle('tg-readonly', !key);
  for (const input of trackBox.querySelectorAll('.tg-input')) input.readOnly = !key;
  const playing = state.playlist.find(p => p.key && p.key === key);
  setTrack({ title: track.title || track.name || '', artist: playing?.artist || '', track: track.num || '' });
  if (key) tagsOf(key).then(t => {
    if (!t || trackNow?.key !== key || trackBox.contains(document.activeElement)) return;
    setTrack({ title: t.title || track.title || '', artist: t.artist || '', track: t.track || track.num || '' });
  }).catch(() => {});
}
