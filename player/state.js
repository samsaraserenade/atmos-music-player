/**
 * js/state.js
 * ─────────────────────────────────────────────────────────────────────────────
 * Single source of truth for all shared mutable state.
 * No imports. No logic. Every module that reads or writes shared data imports
 * this object and mutates its properties in place.
 *
 * ─────────────────────────────────────────────────────────────────────────────
 */

export const state = {
  // ── Music library ─────────────────────────────────────────────────────────
  library: {
    albums:  {},   // { [albumKey]: { album, artist, cover, tracks:[{title,num,key}] } }
    folders: [],   // [{ name }]
  },
  albumCoverSize: 160,              // px — width/height of album art squares
  queueDocked:    true,            // queue is always docked alongside library
  browserOpacity: 69,              // 10–100 — library panel background opacity %
  seekbarOpacity: 80,             // 10–100 — seek bar opacity %

  // ── UI / Atmosphere ──────────────────────────────────────────────────────
  parallaxOn:       true,    // legacy — derived from parallaxStrength; kept for compat
  parallaxStrength: 0,       // 0–100; 0 = off, 50 = original feel, 100 = max movement

  // Atmosphere sliders
  glassBlur:      0,    // 0–50  (px)  — backdrop-filter blur on frost overlay
  glassSaturation:100,  // 0–200 (%)  — backdrop-filter saturate on frost overlay
  vignette:       0,    // 0–100 (%)   — vignette gradient opacity on frost overlay
  bgBrightness:   100,   // 10–100 (%)  — filter brightness on parallax-bg image

  // ── Media player ─────────────────────────────────────────────────────────
  playlist: [],                 // [{ url, name, file? }]
  trackIdx: 0,
  trackKey: null,               // library fileKey of current track (for cross-session restore)
  mediaOpen: false,
  shuffleOn: false,
  repeatMode: 'none',           // 'none' | 'all' | 'one'
  vol: 100,                     // 0–100, kept in sync by setVolume()

  // ── Seek bar visualisation ────────────────────────────────────────────────
  seekStyle: 'waveform',         // 'classic' | 'spectrum' | 'waveform'
  seekColor: {
    mode:   'solid',         // 'gradient' | 'solid' | 'auto'
    stops:  ['#ffffff', '#a3a3a3', '#525252'],  // gradient color stops (2–3)
    solid:  '#ffffff',          // solid fill color
    autoStops: null,            // sampled from bg image — not persisted
  },

};
