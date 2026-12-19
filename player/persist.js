/**
 * js/persist.js
 * ─────────────────────────────────────────────────────────────────────────────
 * Persistence layer: localStorage (settings) + IndexedDB (background image).
 *
 * IMPORTANT: load() is intentionally a pure state writer.  It only mutates
 * state.* properties and returns — it never calls any UI or media functions.
 * main.js is responsible for syncing the DOM after load() returns.
 * ─────────────────────────────────────────────────────────────────────────────
 */

import { state } from './state.js';

const STORAGE_KEY_V4 = 'samsara_v4';
const STORAGE_KEY_V3 = 'samsara_v3';

// Legacy preset → hex maps (for migrating old saves)
const _LEGACY_GRADIENT = {
  default: ['#ffffff', '#a3a3a3', '#525252'],
  sunset:  ['#fb923c', '#f472b6', '#c084fc'],
  aurora:  ['#34d399', '#22d3ee', '#818cf8'],
};
const _LEGACY_SOLID = {
  white:  '#ffffff',
  purple: '#a855f7',
  teal:   '#2dd4bf',
  pink:   '#f472b6',
  amber:  '#fbbf24',
};

// ── localStorage ─────────────────────────────────────────────────────────────

export function save() {
  try {
    localStorage.setItem(STORAGE_KEY_V4, JSON.stringify({
      px:          state.parallaxOn ? 'on' : 'off',
      vol:         state.vol,
      shuffleOn:   state.shuffleOn,
      repeatMode:  state.repeatMode,
      trackIdx:     state.trackIdx,
      trackPos:     state.trackPos,
      trackKey:     state.trackKey,
      albumCoverSize:   state.albumCoverSize,
      queueDocked:      state.queueDocked,
      browserOpacity:   state.browserOpacity,
      seekbarOpacity:   state.seekbarOpacity,
      parallaxStrength: state.parallaxStrength,
      glassBlur:        state.glassBlur,
      glassSaturation:  state.glassSaturation,
      vignette:         state.vignette,
      bgBrightness:     state.bgBrightness,
      seekColor: {
        mode:  state.seekColor.mode,
        stops: [...state.seekColor.stops],
        solid: state.seekColor.solid,
      },
    }));
  } catch (_e) { /* storage quota / private-browse — fail silently */ }
}

export function load() {
  const raw = localStorage.getItem(STORAGE_KEY_V4) || localStorage.getItem(STORAGE_KEY_V3);
  if (!raw) return;
  try {
    const s = JSON.parse(raw);

    state.vol = s.vol ?? 100;


    state.shuffleOn  = s.shuffleOn  ?? false;
    state.repeatMode = s.repeatMode ?? 'none';

    state.parallaxOn = (s.px || 'on') === 'on';



    if (s.trackIdx != null) state.trackIdx = s.trackIdx;
    if (s.trackPos != null) state.trackPos = s.trackPos;
    if (s.trackKey != null) state.trackKey = s.trackKey;



    if (s.albumCoverSize != null) state.albumCoverSize = s.albumCoverSize;
    if (s.queueDocked    != null) state.queueDocked    = s.queueDocked;
    if (s.browserOpacity != null) state.browserOpacity = s.browserOpacity;
    if (s.seekbarOpacity != null) state.seekbarOpacity = s.seekbarOpacity;

    // Parallax strength — migrate from old boolean px flag
    if (s.parallaxStrength != null) {
      state.parallaxStrength = s.parallaxStrength;
    } else {
      // Legacy: px 'on' → 50 (original feel), 'off' → 0
      state.parallaxStrength = (s.px || 'on') === 'on' ? 50 : 0;
    }
    state.parallaxOn = state.parallaxStrength > 0;

    // Atmosphere sliders
    if (s.glassBlur       != null) state.glassBlur       = s.glassBlur;
    if (s.glassSaturation != null) state.glassSaturation = s.glassSaturation;
    if (s.vignette        != null) state.vignette        = s.vignette;
    if (s.bgBrightness    != null) state.bgBrightness    = s.bgBrightness;

    // Seek colour — handle both new format (stops/solid) and legacy (preset)
    if (s.seekColor && typeof s.seekColor === 'object') {
      const sc   = s.seekColor;
      const mode = sc.mode || 'gradient';

      let stops = Array.isArray(sc.stops) && sc.stops.length >= 2
        ? sc.stops
        : _LEGACY_GRADIENT[sc.preset] || _LEGACY_GRADIENT.default;

      let solid = typeof sc.solid === 'string' && sc.solid
        ? sc.solid
        : (_LEGACY_SOLID[sc.preset] || '#ffffff');

      state.seekColor = { mode, stops, solid };
    }

  } catch (_e) { /* corrupt storage — fail silently */ }
}

// ── IndexedDB (background image) ─────────────────────────────────────────────

function openDB() {
  return new Promise((res, rej) => {
    const r = indexedDB.open('samsara_db', 1);
    r.onupgradeneeded = e => e.target.result.createObjectStore('assets');
    r.onsuccess = e => res(e.target.result);
    r.onerror   = e => rej(e.target.error);
  });
}

export async function saveBg(file) {
  try {
    (await openDB())
      .transaction('assets', 'readwrite')
      .objectStore('assets')
      .put(file, 'background');
  } catch (_e) { /* ignore */ }
}

export async function loadBg() {
  try {
    const db   = await openDB();
    const file = await new Promise(res => {
      const r = db.transaction('assets', 'readonly').objectStore('assets').get('background');
      r.onsuccess = e => res(e.target.result || null);
      r.onerror   = () => res(null);
    });
    if (file) {
      document.getElementById('parallax-bg').style.backgroundImage =
        `url(${URL.createObjectURL(file)})`;
    }
  } catch (_e) { /* ignore */ }
}

// ── Waveform cache ────────────────────────────────────────────────────────────

export async function saveWaveformCache(obj) {
  try {
    (await openDB()).transaction('assets','readwrite').objectStore('assets').put(obj,'waveform-cache');
  } catch (_e) { /* ignore */ }
}

export async function loadWaveformCache() {
  try {
    const db = await openDB();
    const v  = await new Promise(res => {
      const r = db.transaction('assets','readonly').objectStore('assets').get('waveform-cache');
      r.onsuccess = e => res(e.target.result || null);
      r.onerror   = () => res(null);
    });
    return (v && typeof v === 'object') ? v : {};
  } catch (_e) { return {}; }
}

// ── Library metadata ──────────────────────────────────────────────────────────

export async function saveLibraryMeta(albums, folders) {
  try {
    (await openDB())
      .transaction('assets', 'readwrite')
      .objectStore('assets')
      .put({ albums, folders }, 'library-meta');
  } catch (_e) { /* ignore */ }
}

export async function loadLibraryMeta() {
  try {
    const db   = await openDB();
    const data = await new Promise(res => {
      const r = db.transaction('assets', 'readonly').objectStore('assets').get('library-meta');
      r.onsuccess = e => res(e.target.result || null);
      r.onerror   = () => res(null);
    });
    return data || { albums: {}, folders: [] };
  } catch (_e) { return { albums: {}, folders: [] }; }
}


// ── Chart history + hidden ranges ─────────────────────────────────────────────

export async function saveTracks(files) {
  try {
    (await openDB())
      .transaction('assets', 'readwrite')
      .objectStore('assets')
      .put(files, 'playlist');
  } catch (_e) { /* ignore */ }
}

export async function loadTracks() {
  try {
    const db    = await openDB();
    const files = await new Promise(res => {
      const r = db.transaction('assets', 'readonly').objectStore('assets').get('playlist');
      r.onsuccess = e => res(e.target.result || null);
      r.onerror   = () => res(null);
    });
    return Array.isArray(files) ? files : [];
  } catch (_e) { return []; }
}
