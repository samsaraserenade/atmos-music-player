/**
 * js/ui.js
 * ─────────────────────────────────────────────────────────────────────────────
 * UI chrome: context menu, parallax, background upload, dropdown system,
 * accordion panels, visibility toggles, and seek-bar style/colour controls.
 * ─────────────────────────────────────────────────────────────────────────────
 */

import { state }                       from './state.js';
import { save, saveBg }                from './persist.js';
import { closeMediaPanel,
         startVizLoop, stopVizLoop,
         invalidateGradCache }          from './media.js';

const $ = id => document.getElementById(id);

const bg   = document.getElementById('parallax-bg');
bg.style.willChange = 'transform';   // promote to compositor layer — parallax transform is free
const menu = document.getElementById('ctx-menu');

// First background click arms a pending-close state (briefly highlights the
// panel edge); the second click within 2 s actually closes the media panel.
let _mediaPendingClose = false;
let _mediaPendingTimer = null;

function _armMediaClose() {
  _mediaPendingClose = true;
  $('media-fullscreen').classList.add('pending-close');
  _mediaPendingTimer = setTimeout(() => {
    _mediaPendingClose = false;
    $('media-fullscreen').classList.remove('pending-close');
  }, 2000);
}

function _cancelMediaClose() {
  _mediaPendingClose = false;
  clearTimeout(_mediaPendingTimer);
  $('media-fullscreen').classList.remove('pending-close');
}

document.addEventListener('click', e => {
  if (!$('media-fullscreen').contains(e.target)) {
    if (state.mediaOpen) {
      if (_mediaPendingClose) {
        _cancelMediaClose();
        closeMediaPanel();
      } else {
        _armMediaClose();
      }
    }
  } else {
    // Clicked inside the panel — cancel any pending close
    if (_mediaPendingClose) _cancelMediaClose();
  }
});

$('media-fullscreen').addEventListener('click', e => e.stopPropagation());

// Capture-phase: close the main context menu when clicking anywhere in the media panel
$('media-fullscreen').addEventListener('click', () => {
  if (menu?.classList.contains('visible')) closeMenu();
}, { capture: true });

document.addEventListener('keydown', e => {
  if (e.key === 'Escape') {
    closeMenu();
    closeMediaPanel();
  }
});

// ── Context menu ──────────────────────────────────────────────────────────────

export function openMenu(x, y) {
  menu.classList.remove('visible');
  menu.style.cssText = 'left:0;top:0;visibility:hidden';
  menu.classList.add('visible');
  menu.style.left = (x + menu.offsetWidth  > innerWidth  - 8 ? x - menu.offsetWidth  : x) + 'px';
  menu.style.top  = (y + menu.offsetHeight > innerHeight - 8 ? y - menu.offsetHeight : y) + 'px';
  menu.style.visibility = '';
  menu.querySelectorAll('.ctx-sub').forEach(s => {
    s.classList.toggle('flip', s.parentElement.getBoundingClientRect().right + 180 > innerWidth);
  });
}

export function closeMenu() { menu?.classList.remove('visible'); }

// Right-click places live in places.js

// ── Parallax ──────────────────────────────────────────────────────────────────

/** Set parallax strength (0–100). 0 = disabled. */
export function setParallaxStrength(v) {
  const strength = Math.max(0, Math.min(100, Number(v) || 0));
  state.parallaxStrength = strength;
  state.parallaxOn       = strength > 0;
  if (strength === 0) bg.style.transform = 'translate3d(0,0,0) scale(1)';
  const slider = $('px-strength');
  if (slider) slider.value = strength;
  const valEl = $('px-strength-val');
  if (valEl) valEl.textContent = strength + '%';
  save();
}

/** Legacy shim — called from app.js with 'on'/'off'. */
export function setPx(v) {
  if (v === 'on')  return setParallaxStrength(state.parallaxStrength > 0 ? state.parallaxStrength : 50);
  if (v === 'off') return setParallaxStrength(0);
  setParallaxStrength(Number(v));
}

const _pxSlider = $('px-strength');
if (_pxSlider) {
  _pxSlider.addEventListener('input', e => {
    e.stopPropagation();
    setParallaxStrength(parseInt(e.target.value, 10));
  });
  _pxSlider.addEventListener('click', e => e.stopPropagation());
  _pxSlider.closest('.lib-slider-row')?.addEventListener('click', e => e.stopPropagation());
}

$('px-toggle-row')?.addEventListener('click', e => e.stopPropagation());


let _parallaxRaf = null;
document.addEventListener('mousemove', e => {
  if (!state.parallaxOn) return;
  if (_parallaxRaf) return;
  _parallaxRaf = requestAnimationFrame(() => {
    _parallaxRaf = null;
    // At strength=50: divisor=40 (original). At strength=100: divisor=20 (max). Linear.
    const divisor = 2000 / (state.parallaxStrength || 50);
    bg.style.transform =
      `translate3d(${(innerWidth  / 2 - e.pageX) / divisor}px,` +
      `${(innerHeight / 2 - e.pageY) / divisor}px,0) scale(1.1)`;
  });
});

// ── Background upload ─────────────────────────────────────────────────────────

$('bg-item').addEventListener('click', e => {
  e.stopPropagation();
  closeMenu();
  $('bg-upload').click();
});

$('bg-upload').addEventListener('change', async e => {
  const f = e.target.files[0];
  if (f) {
    bg.style.backgroundImage = `url(${URL.createObjectURL(f)})`;
    await saveBg(f);
    resampleBgColors();
  }
});

/** Set the parallax background directly from a data: or blob: URL.
 *  Used by the "Use Cover Art" feature — does NOT call saveBg so the
 *  user's chosen wallpaper is preserved and restored when the toggle is off. */
export function setBgFromDataUrl(dataUrl) {
  bg.style.backgroundImage = `url(${dataUrl})`;
  resampleBgColors();
}

// ── Seek style ────────────────────────────────────────────────────────────────

export function applySeekStyle(v) {
  state.seekStyle = v;
  document.body.classList.toggle('seek-viz', v !== 'classic');
  _applySeekFillCSSVar();
  // Start/stop the viz loop based on the new style
  if (v === 'classic') stopVizLoop();
  else if (state.mediaOpen) startVizLoop();
  save();
}


// ── Seek colour — custom color picker ────────────────────────────────────────

const SEEK_COLOR_MODES  = ['gradient', 'solid', 'auto'];
const SEEK_COLOR_LABELS = { gradient: 'Gradient', solid: 'Solid', auto: 'Auto' };

// ── Background colour sampler ─────────────────────────────────────────────────

/** Sample 3 colours from the parallax-bg image and store in state.seekColor.autoStops.
 *  Called on startup and whenever the background changes.
 *  Exported so main.js can call it after loadBg() resolves. */
export async function resampleBgColors() {
  const bgEl = document.getElementById('parallax-bg');
  const raw  = getComputedStyle(bgEl).backgroundImage;
  const m    = raw.match(/url\(["']?([^"')]+)["']?\)/);
  if (!m) return;
  const url = m[1];

  const stops = await new Promise(res => {
    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.onload = () => {
      try {
        const W = 300, H = 20;
        const c = document.createElement('canvas');
        c.width = W; c.height = H;
        const gc = c.getContext('2d', { willReadFrequently: true });
        // Sample from the lower half of the image (where the bar roughly sits)
        gc.drawImage(img, 0, img.height * 0.55, img.width, img.height * 0.45, 0, 0, W, H);
        const result = [40, 150, 260].map(x => {
          const d = gc.getImageData(x, 10, 1, 1).data;
          // Boost vibrancy: push towards a more saturated version
          const [r, g, b] = [d[0], d[1], d[2]];
          return '#' + [r, g, b].map(v => Math.min(255, v).toString(16).padStart(2, '0')).join('');
        });
        res(result);
      } catch (_e) { res(null); }
    };
    img.onerror = () => res(null);
    img.src = url;
  });

  if (stops) {
    state.seekColor.autoStops = stops;
    invalidateGradCache();   // auto stops changed — rebuild gradient next frame
    if (state.seekColor.mode === 'auto') {
      _applySeekFillCSSVar();
      _refreshAutoPreview();
    }
  }
}

/**
 * Apply current state.seekColor to the CSS var and sync all picker UI.
 * Called from main.js on startup and internally whenever color changes.
 */
export function applySeekColor() {
  // Always white (7 Dec): no colour options
  state.seekColor = { ...(state.seekColor || {}), mode: 'solid', solid: '#ffffff' };
  _syncPickerUI();
  _applySeekFillCSSVar();
}

/** Compute CSS fill value and write it to --seek-fill */
function _applySeekFillCSSVar() {
  const { mode, stops, solid, autoStops } = state.seekColor;
  let fill;
  if (mode === 'auto') {
    const s = autoStops && autoStops.length >= 2 ? autoStops : ['#ffffff', '#a3a3a3', '#525252'];
    fill = `linear-gradient(90deg, ${s.join(', ')})`;
  } else if (mode === 'gradient' && Array.isArray(stops) && stops.length >= 2) {
    fill = `linear-gradient(90deg, ${stops.join(', ')})`;
  } else {
    fill = solid || '#ffffff';
  }
  document.documentElement.style.setProperty('--seek-fill', fill);
}

function _refreshAutoPreview() {
  const { autoStops } = state.seekColor;
  const preview = $('sc-auto-preview');
  if (!preview) return;
  if (autoStops && autoStops.length >= 2) {
    preview.style.background = `linear-gradient(90deg, ${autoStops.join(', ')})`;
  } else {
    preview.style.background = 'rgba(255,255,255,0.15)';
  }
}

/** Sync all picker DOM elements to state.seekColor */
function _syncPickerUI() {
  const { mode, stops, solid } = state.seekColor;
  const isGrad  = mode === 'gradient';
  const isSolid = mode === 'solid';
  const isAuto  = mode === 'auto';

  document.querySelectorAll('#sc-mode-seg button').forEach(b => b.classList.toggle('active', b.dataset.mode === mode));

  $('sc-gradient-panel').style.display = isGrad  ? '' : 'none';
  $('sc-solid-panel').style.display    = isSolid ? '' : 'none';
  $('sc-auto-panel').style.display     = isAuto  ? '' : 'none';

  if (isGrad && Array.isArray(stops)) {
    stops.forEach((c, i) => {
      const inp = $(`sc-stop-${i}`);
      if (inp) inp.value = _toHex6(c);
      const dot = $(`sd-dot-${i}`);
      if (dot) dot.style.background = _toHex6(c);
    });
    _refreshGradientPreview();
  } else if (isSolid) {
    $('sc-solid-inp').value = _toHex6(solid || '#ffffff');
    const dot = $('sd-dot-solid');
    if (dot) dot.style.background = _toHex6(solid || '#ffffff');
    _refreshSolidPreview();
  } else if (isAuto) {
    _refreshAutoPreview();
  }
}

function _refreshGradientPreview() {
  const { stops } = state.seekColor;
  if (!stops || stops.length < 2) return;
  $('sc-gradient-preview').style.background = `linear-gradient(90deg, ${stops.join(', ')})`;
}

function _refreshSolidPreview() {
  $('sc-solid-preview').style.background = state.seekColor.solid || '#ffffff';
}

/** Ensure a colour string is a valid 6-char hex (for <input type=color>) */
function _toHex6(c) {
  if (/^#[0-9a-f]{6}$/i.test(c)) return c;
  // Try to parse 3-char hex
  const m3 = c.match(/^#([0-9a-f])([0-9a-f])([0-9a-f])$/i);
  if (m3) return `#${m3[1]}${m3[1]}${m3[2]}${m3[2]}${m3[3]}${m3[3]}`;
  return '#ffffff'; // fallback
}

// Mode toggle — clicking cycles gradient → solid → auto → gradient…
$('sc-mode-seg')?.addEventListener('click', e => {
  e.stopPropagation();
  const next = e.target.closest('button')?.dataset.mode;
  if (!SEEK_COLOR_MODES.includes(next) || next === state.seekColor.mode) return;
  state.seekColor.mode = next;
  invalidateGradCache();
  applySeekColor();
  save();
  if (next === 'auto') resampleBgColors();
});

// ── UI bug fix: stop ctx-panel clicks from reaching document close handler ─────
// Also prevent native color-picker dialog dismiss from closing the menu.

let _colorPickerActive = false;

document.querySelectorAll('.ctx-panel').forEach(panel => {
  panel.addEventListener('click',      e => e.stopPropagation());
  panel.addEventListener('mousedown',  e => e.stopPropagation());
});

document.querySelectorAll('.sc-color-inp').forEach(inp => {
  inp.addEventListener('mousedown', e => { e.stopPropagation(); _colorPickerActive = true; });
  inp.addEventListener('focus',     ()  => { _colorPickerActive = true; });
  inp.addEventListener('blur',      ()  => { setTimeout(() => { _colorPickerActive = false; }, 200); });
  inp.addEventListener('click',     e  => e.stopPropagation());
  inp.addEventListener('keydown',   e  => e.stopPropagation());
});

// Patch the existing document close-menu listener to respect the color picker flag
const _origCloseOnClick = e => { if (!_colorPickerActive && !menu.contains(e.target)) closeMenu(); };
document.addEventListener('click', _origCloseOnClick);

// Gradient stop inputs
[0, 1, 2].forEach(i => {
  const inp = $(`sc-stop-${i}`);
  if (!inp) return;
  inp.addEventListener('input', e => {
    e.stopPropagation();
    const newStops = [...state.seekColor.stops];
    newStops[i] = e.target.value;
    state.seekColor.stops = newStops;
    invalidateGradCache();
    _refreshGradientPreview();
    _applySeekFillCSSVar();
    save();
    // sync dot background
    const dot = $(`sd-dot-${i}`);
    if (dot) dot.style.background = e.target.value;
  });
  inp.addEventListener('click',   e => e.stopPropagation());
  inp.addEventListener('keydown', e => e.stopPropagation());
});

// Solid colour input
$('sc-solid-inp').addEventListener('input', e => {
  e.stopPropagation();
  state.seekColor.solid = e.target.value;
  invalidateGradCache();
  _refreshSolidPreview();
  _applySeekFillCSSVar();
  save();
  const dot = $('sd-dot-solid');
  if (dot) dot.style.background = e.target.value;
});
$('sc-solid-inp').addEventListener('click',   e => e.stopPropagation());
$('sc-solid-inp').addEventListener('keydown', e => e.stopPropagation());

// ── Atmosphere sliders ────────────────────────────────────────────────────────

export function applyGlassBlur(v) {
  state.glassBlur = v;
  document.documentElement.style.setProperty('--glass-blur', v + 'px');
  const el = $('atm-glass-blur-val');
  if (el) el.textContent = v + 'px';
}

export function applyGlassSaturation(v) {
  state.glassSaturation = v;
  document.documentElement.style.setProperty('--glass-sat', v + '%');
  const el = $('atm-glass-sat-val');
  if (el) el.textContent = v + '%';
}

export function applyVignette(v) {
  state.vignette = v;
  document.documentElement.style.setProperty('--vignette-opacity', (v / 100).toFixed(2));
  const el = $('atm-vignette-val');
  if (el) el.textContent = v + '%';
}

export function applyBgBrightness(v) {
  state.bgBrightness = v;
  document.documentElement.style.setProperty('--bg-brightness', (v / 100).toFixed(2));
  const el = $('atm-brightness-val');
  if (el) el.textContent = v + '%';
}

;[
  ['atm-glass-blur',  v => { state.glassBlur = v;       applyGlassBlur(v);       save(); }],
  ['atm-glass-sat',   v => { state.glassSaturation = v; applyGlassSaturation(v); save(); }],
  ['atm-vignette',    v => { state.vignette = v;         applyVignette(v);        save(); }],
  ['atm-brightness',  v => { state.bgBrightness = v;    applyBgBrightness(v);    save(); }],
].forEach(([id, fn]) => {
  const el = $(id);
  if (!el) return;
  el.addEventListener('input', e => { e.stopPropagation(); fn(parseInt(e.target.value, 10)); });
  el.addEventListener('click', e => e.stopPropagation());
  el.closest('.lib-slider-row')?.addEventListener('click', e => e.stopPropagation());
});

// ── Accordion ─────────────────────────────────────────────────────────────────

const ACCORDIONS = [];

ACCORDIONS.forEach(key => {
  const acc   = $('acc-'   + key);
  const panel = $('panel-' + key);
  if (!acc || !panel) return;
  acc.addEventListener('click', e => {
    e.stopPropagation();
    const isOpen = panel.classList.contains('open');
    ACCORDIONS.forEach(k => {
      const p = $('panel-' + k), a = $('acc-' + k);
      if (p) p.classList.remove('open');
      if (a) a.classList.remove('open');
    });
    if (!isOpen) {
      panel.classList.add('open');
      acc.classList.add('open');
    }
  });
});
