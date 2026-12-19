/**
 * js/media.js
 * ─────────────────────────────────────────────────────────────────────────────
 * Audio player: playback controls, seek, volume, shuffle/repeat,
 * playlist management, full-width media panel open/close.
 *
 * Also owns the seek-bar visualiser:
 *   • 'classic'  — the original thin progress fill (no canvas).
 *   • 'freqbars' — live FFT frequency bars drawn on #mp-viz-canvas.
 *   • 'waveform' — decoded PCM waveform with played/unplayed split.
 *
 * AudioContext is created lazily on the first file-upload (a user gesture)
 * so browsers never block it. MediaElementSource is created exactly once.
 * ─────────────────────────────────────────────────────────────────────────────
 */

import { state } from './state.js';
import { save, saveTracks, saveWaveformCache, loadWaveformCache, saveLibraryMeta } from './persist.js';
import { getAlbums, hasLibrary, resolveFile, getFilePath } from './library.js';
import { fillAlbumEditor, fillTrackEditor } from './tags.js';

const $ = id => document.getElementById(id);

const player = document.getElementById('audio-player');

// ── Colour helpers (shared with ui.js via state.seekColor) ───────────────────
// Kept as fallback defaults only; ui.js now owns the picker UI.
export const GRADIENT_PRESETS = {
  default: ['#ffffff', '#a3a3a3', '#525252'],
  sunset:  ['#fb923c', '#f472b6', '#c084fc'],
  aurora:  ['#34d399', '#22d3ee', '#818cf8'],
};

export const SOLID_PRESETS = {
  white:  '#ffffff',
  purple: '#a855f7',
  teal:   '#2dd4bf',
  pink:   '#f472b6',
  amber:  '#fbbf24',
};

// ── Audio context & analyser (lazy) ──────────────────────────────────────────

let _audioCtx  = null;
let _analyser  = null;
let _waveData  = null;
let _waveDataMax = 1;          // pre-computed peak; avoids Math.max(...500 floats) per frame
let _pendingWaveformFile = null;
let _pendingWaveformKey  = null;

// ── Canvas state (all cached to avoid per-frame layout reads) ─────────────────
let _vizCanvas = null;
let _vizCtx    = null;
let _vizW      = 0;
let _vizH      = 0;

// ── Gradient cache ────────────────────────────────────────────────────────────
let _gradCache    = null;
let _gradCacheKey = '';   // stops.join(',')+W — invalidated on color or size change

// ── Idle sine-wave Path2D cache ───────────────────────────────────────────────
let _idlePath  = null;
let _idlePathW = 0;
let _idlePathH = 0;

// Waveform amplitude cache: { [trackKey]: number[] }
// Populated from IDB on startup — waveforms render instantly without file access.
let _waveCache = {};

export async function initWaveformCache() {
  _waveCache = await loadWaveformCache();
}

function initAudioCtx() {
  if (_audioCtx) {
    if (_audioCtx.state === 'suspended') _audioCtx.resume();
    return;
  }
  _audioCtx = new (window.AudioContext || window.webkitAudioContext)();
  _analyser = _audioCtx.createAnalyser();
  _analyser.fftSize = 2048;
  const src = _audioCtx.createMediaElementSource(player);
  src.connect(_analyser);
  _analyser.connect(_audioCtx.destination);

  if (_pendingWaveformFile) {
    const f = _pendingWaveformFile;
    const k = _pendingWaveformKey;
    _pendingWaveformFile = null;
    _pendingWaveformKey  = null;
    decodeWaveform(f, k);
  }
}

async function decodeWaveform(file, trackKey) {
  if (!file) { _waveData = null; _vizLastKey = ''; return; }

  // Serve from cache — no file access needed
  if (trackKey && _waveCache[trackKey]) {
    _waveData    = new Float32Array(_waveCache[trackKey]); _vizLastKey = '';
    _waveDataMax = 0;
    for (let i = 0; i < _waveData.length; i++) if (_waveData[i] > _waveDataMax) _waveDataMax = _waveData[i];
    if (_waveDataMax === 0) _waveDataMax = 1;
    return;
  }

  if (!_audioCtx) {
    _pendingWaveformFile = file;
    _pendingWaveformKey  = trackKey || null;
    return;
  }
  try {
    let buf;
    if (typeof file === 'string') {
      // Electron: file is a file:// URL — fetch it to get array buffer
      const resp = await fetch(file);
      buf = await resp.arrayBuffer();
    } else {
      buf = await file.arrayBuffer();
    }
    const decoded = await _audioCtx.decodeAudioData(buf);
    const ch      = decoded.getChannelData(0);
    const bins    = 500;
    const step    = Math.max(1, Math.floor(ch.length / bins));
    _waveData    = new Float32Array(bins); _vizLastKey = '';
    _waveDataMax = 0;
    for (let i = 0; i < bins; i++) {
      let sum = 0;
      for (let j = 0; j < step; j++) sum += Math.abs(ch[i * step + j] || 0);
      _waveData[i] = sum / step;
      if (_waveData[i] > _waveDataMax) _waveDataMax = _waveData[i];
    }
    if (_waveDataMax === 0) _waveDataMax = 1;
    if (trackKey) {
      _waveCache[trackKey] = Array.from(_waveData);
      saveWaveformCache(_waveCache); // fire-and-forget
    }
  } catch (_e) { _waveData = null; _vizLastKey = ''; }
}

// ── Canvas helpers ────────────────────────────────────────────────────────────

/** Build the active fill paint (gradient or solid) for the played portion.
 *  The CanvasGradient is cached by color-key + canvas width; recreated only
 *  when the palette or canvas size changes — not on every frame. */
function getSeekPaint(gc, W) {
  const { mode, stops, solid, autoStops } = state.seekColor;

  if (mode === 'solid') return solid || '#ffffff';

  const s = mode === 'auto'
    ? (autoStops && autoStops.length >= 2 ? autoStops : ['#ffffff', '#a3a3a3', '#525252'])
    : (Array.isArray(stops) && stops.length >= 2 ? stops : ['#ffffff', '#a3a3a3', '#525252']);

  const key = s.join(',') + '|' + W;
  if (_gradCache && _gradCacheKey === key) return _gradCache;

  const g = gc.createLinearGradient(0, 0, W, 0);
  s.forEach((c, i) => g.addColorStop(i / (s.length - 1), c));
  _gradCache    = g;
  _gradCacheKey = key;
  return g;
}

/** Safe roundRect — falls back to rect() on older engines. */
function rrect(gc, x, y, w, h, r) {
  if (w <= 0 || h <= 0) return;
  const rx = Math.min(r, w / 2, h / 2);
  if (gc.roundRect) { gc.roundRect(x, y, w, h, rx); }
  else              { gc.rect(x, y, w, h); }
}

// ── Waveform renderer ─────────────────────────────────────────────────────────

function drawWaveform(gc, W, H) {
  gc.clearRect(0, 0, W, H);
  const pct   = player.duration ? player.currentTime / player.duration : 0;
  const pxPld = pct * W;
  const mid   = H / 2;
  const paint = getSeekPaint(gc, W);

  if (!_waveData) {
    // Idle: faint sine wave — cached as a Path2D so sine is computed only when size changes
    if (!_idlePath || _idlePathW !== W || _idlePathH !== H) {
      _idlePath = new Path2D();
      _idlePath.moveTo(0, mid + Math.sin(0) * H * 0.12);
      for (let x = 1; x <= W; x++) {
        _idlePath.lineTo(x, mid + Math.sin(x * 0.035) * H * 0.12);
      }
      _idlePathW = W;
      _idlePathH = H;
    }
    gc.strokeStyle = 'rgba(255,255,255,0.06)';
    gc.lineWidth   = 1;
    gc.stroke(_idlePath);
    return;
  }

  // Pick a bar count based on the canvas' current width (resolution) so the
  // seek bar reads cleanly at any panel size: roughly one bar per targetPxPerBin
  // CSS pixels, clamped so bars never get too thin (cramped) or too fat (sparse)
  // and never exceed the number of raw decoded samples available.
  const rawBins        = _waveData.length;
  const targetPxPerBin = 4.5;
  const minBins        = 40;
  const maxBins        = rawBins;
  const bins           = Math.max(minBins, Math.min(maxBins, Math.round(W / targetPxPerBin)));
  const pxPerBin        = W / bins;
  const barW            = Math.max(1, pxPerBin * 0.65);
  const halfGap          = (pxPerBin - barW) / 2;

  // Mirrored waveform bars — _waveDataMax computed once at decode, not here.
  // Each bar averages a fractional slice of the raw samples (rawBins / bins
  // may not be an integer), so bars stay evenly spread across the data at
  // any bin count.
  for (let i = 0; i < bins; i++) {
    const start = Math.floor((i * rawBins) / bins);
    const end   = Math.max(start + 1, Math.floor(((i + 1) * rawBins) / bins));
    let sum = 0, cnt = 0;
    for (let j = start; j < end; j++) { sum += _waveData[j]; cnt++; }
    const amp = cnt ? sum / cnt : 0;

    const x   = i * pxPerBin + halfGap;
    const cx  = x + barW / 2;
    const h   = Math.max(1, (amp / _waveDataMax) * H * 0.44);
    gc.fillStyle = cx < pxPld ? paint : 'rgba(255,255,255,0.07)';
    gc.beginPath();
    rrect(gc, x, mid - h, barW, h * 2, barW * 0.5);
    gc.fill();
  }

  // Playhead line
  gc.strokeStyle = 'rgba(255,255,255,0.55)';
  gc.lineWidth   = 1.5;
  gc.shadowColor = 'rgba(255,255,255,0.25)';
  gc.shadowBlur  = 5;
  gc.beginPath();
  gc.moveTo(pxPld, mid - H * 0.38);
  gc.lineTo(pxPld, mid + H * 0.38);
  gc.stroke();
  gc.shadowBlur = 0;

  // Playhead knob
  gc.fillStyle   = '#fff';
  gc.shadowColor = 'rgba(255,255,255,0.4)';
  gc.shadowBlur  = 7;
  gc.beginPath();
  gc.arc(pxPld, mid, 3.5, 0, Math.PI * 2);
  gc.fill();
  gc.shadowBlur = 0;
}

// ── Master draw call ──────────────────────────────────────────────────────────

function drawViz() {
  if (!_vizCtx || !_vizW || !_vizH) return;
  if (state.seekStyle === 'waveform') drawWaveform(_vizCtx, _vizW, _vizH);
}

// ── Canvas ResizeObserver — keeps _vizW/_vizH current without per-frame layout reads ──
;(function _initCanvasObserver() {
  const canvas = $('mp-viz-canvas');
  if (!canvas) return;
  _vizCanvas = canvas;
  _vizCtx    = canvas.getContext('2d');

  const ro = new ResizeObserver(entries => {
    for (const e of entries) {
      _vizW = Math.round(e.contentRect.width);
      _vizH = Math.round(e.contentRect.height);
      if (_vizW && _vizH) {
        canvas.width  = _vizW;
        canvas.height = _vizH;
        // Canvas was resized (or restored from 0 after panel close) — if the
        // loop isn't already running (e.g. paused), repaint once so the seek
        // bar doesn't stay blank after the panel is reopened.
        if (_vizRafId === null && state.seekStyle !== 'classic') {
          requestAnimationFrame(drawViz);
        }
      }
      // Canvas resize invalidates any cached gradient (tied to old width)
      _gradCache    = null;
      _gradCacheKey = '';
      // Also invalidate idle path
      _idlePath = null;
    }
  });
  ro.observe(canvas);
}());

// ── Demand-driven viz loop ────────────────────────────────────────────────────
// The loop only runs while the panel is open AND audio is playing.
// This eliminates ~3600 wasted canvas draw calls per minute when paused/idle.

let _vizRafId = null;

// At most 60 frames a second (a 144 Hz screen asks 144), and only when what the bar shows
// changed: the played-up-to pixel, the song's waveform, the bar's size.
let _vizLastAt = 0, _vizLastKey = '';
function _vizTick(now) {
  _vizRafId = requestAnimationFrame(_vizTick);
  if (now - _vizLastAt < 1000 / 60 - 1) return;
  const pct = player.duration ? player.currentTime / player.duration : 0;
  const key = `${Math.round(pct * _vizW * (window.devicePixelRatio || 1))}|${_vizW}|${_vizH}|${_waveData?.length || 0}|${_waveDataMax}`;
  if (key === _vizLastKey) return;
  _vizLastAt = now;
  _vizLastKey = key;
  drawViz();
}

export function startVizLoop() {
  if (_vizRafId !== null || state.seekStyle === 'classic') return;
  _vizRafId = requestAnimationFrame(_vizTick);
}

export function stopVizLoop() {
  if (_vizRafId !== null) {
    cancelAnimationFrame(_vizRafId);
    _vizRafId = null;
  }
}

/** Call whenever seek color changes so the cached gradient is rebuilt next frame. */
export function invalidateGradCache() {
  _gradCache    = null;
  _gradCacheKey = '';
}

// ── Helpers ───────────────────────────────────────────────────────────────────

function fmt(s) {
  const m = Math.floor(s / 60);
  const x = Math.floor(s % 60);
  return `${m}:${x < 10 ? '0' : ''}${x}`;
}

// Debounced save: collapses rapid localStorage writes (e.g. during volume drag)
// into a single write 300 ms after the last call.
let _saveTimer = null;
function _debouncedSave() {
  clearTimeout(_saveTimer);
  _saveTimer = setTimeout(save, 300);
}

function getNextIndex() {
  if (state.repeatMode === 'one') return state.trackIdx;
  if (state.shuffleOn) {
    let next;
    do { next = Math.floor(Math.random() * state.playlist.length); }
    while (state.playlist.length > 1 && next === state.trackIdx);
    return next;
  }
  return (state.trackIdx + 1) % state.playlist.length;
}

// ── Playback UI ───────────────────────────────────────────────────────────────

export function setPlaying(on) {
  $('mp-pp-icon-play').style.display  = on ? 'none' : '';
  $('mp-pp-icon-pause').style.display = on ? '' : 'none';
  $('ma-icon')?.classList.toggle('spin', on);
  $('mp-album-art').classList.toggle('spin', on);
  const wrap = $('mp-album-art-wrap');
  if (wrap) wrap.classList.toggle('playing', on);
  document.body.classList.toggle('is-playing', on);
  _npCard?.classList.toggle('is-playing', on);
  // Run viz loop only while playing and panel is open
  if (on) startVizLoop();
  else stopVizLoop();
}

export function syncTrack() {
  const name = state.playlist.length
    ? state.playlist[state.trackIdx].name
    : 'No track loaded';
  const pillTitle = $('ma-title');
  if (pillTitle) pillTitle.textContent = name;
  $('mp-track-name').textContent = name;
  const cur = state.playlist[state.trackIdx];
  $('mp-track-sub').textContent  = state.playlist.length
    ? (cur?.artist ? cur.artist : `Track ${state.trackIdx + 1} of ${state.playlist.length}`)
    : 'Click to search';
}

export function updateProgress() {
  if (isNaN(player.duration)) return;
  const pct = (player.currentTime / player.duration) * 100;
  $('mp-seek-input').value      = pct;
  $('mp-cur-fs').textContent    = fmt(player.currentTime);
  $('mp-dur-fs').textContent    = fmt(player.duration);
  _npProgress(pct);
  if (state.seekStyle === 'classic') {
    $('mp-seek-fill').style.width = pct + '%';
    $('mp-seek-thumb').style.left = pct + '%';
  }
}

// ── Shuffle / Repeat ──────────────────────────────────────────────────────────

export function updateShuffleBtn() {
  $('mp-shuffle-btn').classList.toggle('active-mode', state.shuffleOn);
}

export function updateRepeatBtn() {
  const btn = $('mp-repeat-btn');
  if (state.repeatMode === 'none') {
    btn.classList.remove('active-mode');
    btn.title = 'Repeat';
  } else if (state.repeatMode === 'all') {
    btn.classList.add('active-mode');
    btn.title = 'Repeat All';
  } else {
    btn.classList.add('active-mode');
    btn.title = 'Repeat One';
  }
}

// ── Volume ────────────────────────────────────────────────────────────────────

export function setVolume(v) {
  v = parseFloat(v);
  player.volume                = v / 100;
  state.vol                    = v;
  $('mp-vol-fill').style.width = v + '%';
  $('mp-vol-pct').textContent  = Math.round(v) + '%';
  $('mp-vol-input').value      = v;

  const icon = $('mp-mute-btn');
  if (v === 0) {
    icon.innerHTML = '<svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor"><path d="M16.5 12c0-1.77-1.02-3.29-2.5-4.03v2.21l2.45 2.45c.03-.2.05-.41.05-.63zm2.5 0c0 .94-.2 1.82-.54 2.64l1.51 1.51C20.63 14.91 21 13.5 21 12c0-4.28-2.99-7.86-7-8.77v2.06c2.89.86 5 3.54 5 6.71zM4.27 3L3 4.27 7.73 9H3v6h4l5 5v-6.73l4.25 4.25c-.67.52-1.42.93-2.25 1.18v2.06c1.38-.31 2.63-.95 3.69-1.81L19.73 21 21 19.73l-9-9L4.27 3zM12 4L9.91 6.09 12 8.18V4z"/></svg>';
  } else if (v < 50) {
    icon.innerHTML = '<svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor"><path d="M18.5 12c0-1.77-1.02-3.29-2.5-4.03v8.05c1.48-.73 2.5-2.25 2.5-4.02zM5 9v6h4l5 5V4L9 9H5z"/></svg>';
  } else {
    icon.innerHTML = '<svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor"><path d="M3 9v6h4l5 5V4L7 9H3zm13.5 3c0-1.77-1.02-3.29-2.5-4.03v8.05c1.48-.73 2.5-2.25 2.5-4.02zM14 3.23v2.06c2.89.86 5 3.54 5 6.71s-2.11 5.85-5 6.71v2.06c4.01-.91 7-4.49 7-8.77s-2.99-7.86-7-8.77z"/></svg>';
  }
  _debouncedSave();   // collapse rapid writes during drag into one 300 ms write
}

// ── Track loading ─────────────────────────────────────────────────────────────

export function loadTrack(i) {
  if (!state.playlist[i]) return;
  state.trackIdx = i;
  state.trackPos = 0;
  state.trackKey = state.playlist[i].key || null;  // persist library key for cross-session restore
  player.src     = state.playlist[i].url;
  syncTrack();
  player.play();
  setPlaying(true);
  const t = state.playlist[i];
  if (t.file) decodeWaveform(t.file, t.key || null);
  else if (window.electronFS && t.url) decodeWaveform(t.url, t.key || null);
  else        _waveData = null;
  _vizLastKey = '';
  _renderSide();  // the card and the list; the grid stays as it is (rebuilding it re-decoded every cover)
  save();
  // If "Use Cover Art" bg mode is on, update the background for this track
  _maybeUpdateBgFromCover(t.key);
}

export function togglePlay() {
  if (player.paused && state.playlist.length) {
    initAudioCtx();
    player.play(); setPlaying(true);
  } else if (!player.paused) {
    player.pause(); setPlaying(false);
  }
}

// ── Dock motion ──────────────────────────────────────────────────────────────
// The wheel moves a target; the panel eases toward it every frame. When the
// wheel goes quiet the target settles: below the bar it snaps to HIDDEN or
// BAR, near the top it snaps fully open (0), in between it stays where it is.

const _EASE        = 0.2;    // share of the remaining distance per frame
const _SETTLE_MS   = 140;    // wheel quiet time before settling
const _TOP_SNAP    = 0.22;   // within this share of the height → snap to top

let _physPos = null;
let _physVel = 0;            // kept for the scrollbar API
let _physRaf = null;
let _target  = null;
let _settleTimer = null;
let _snapsCache = null;      // cached [HIDDEN, BAR], invalidated on resize

function _snaps() {
  if (_snapsCache) return _snapsCache;
  const wrap = $('mp-browser-wrap');
  const bh = wrap
    ? Math.ceil(wrap.getBoundingClientRect().height)
    : (window.innerHeight - 114);
  return (_snapsCache = [bh + 70, bh]);
}

// The panel can travel all the way to the top
function _minY() { return window.__mpTop || 0; }  // under Music's own title row, when it has one

function _applyPhysPos(y) {
  return;  // no dock (7 Dec): the grid fills the window, the waveform sits at its foot
  const mf = $('media-fullscreen');
  if (mf) mf.style.transform = `translateY(${y}px)`;
  const visH = Math.max(0, window.innerHeight - y - 54);
  document.documentElement.style.setProperty('--browser-vis-h', visH + 'px');
}

function _syncFromPos(pos) {
  const [HIDDEN, BAR] = _snaps();
  const mf = $('media-fullscreen');
  if (!mf) return;

  const shouldOpen    = pos < HIDDEN - 15;
  const shouldBrowser = pos < BAR    - 15;

  if (shouldOpen !== state.mediaOpen) {
    state.mediaOpen = shouldOpen;
    mf.classList.toggle('open', shouldOpen);
    $('media-pill')?.classList.toggle('hidden-pill', shouldOpen);
    if (!shouldOpen) {
      mf.classList.remove('browser-open');
      _browserOpen = false;
      stopVizLoop();
    } else if (!player.paused) {
      startVizLoop();
    }
  }

  if (shouldBrowser !== _browserOpen) {
    _browserOpen = shouldBrowser;
    mf.classList.toggle('browser-open', shouldBrowser);
    if (shouldBrowser) requestAnimationFrame(() => renderBrowser());
  }
}

function _settleTarget() {
  const [HIDDEN, BAR] = _snaps();
  if (_target > BAR) _target = _target > BAR + (HIDDEN - BAR) * 0.5 ? HIDDEN : BAR;
  else if (_target < window.innerHeight * _TOP_SNAP) _target = _minY();
  else if (BAR - _target < 40) _target = BAR;
  _run();
}

function _physTick() {
  const d = _target - _physPos;
  if (Math.abs(d) < 0.5) {
    _physPos = _target;
    _physVel = 0;
    _applyPhysPos(_physPos);
    _syncFromPos(_physPos);
    _physRaf = null;
    return;
  }
  _physVel = d * _EASE;
  _physPos += _physVel;
  _applyPhysPos(_physPos);
  _syncFromPos(_physPos);
  _physRaf = requestAnimationFrame(_physTick);
}

function _run() {
  if (_physPos === null) _physPos = _snaps()[0];
  if (!_physRaf) _physRaf = requestAnimationFrame(_physTick);
}

function _nudgeTo(targetY) {
  if (_physPos === null) _physPos = _snaps()[0];
  clearTimeout(_settleTimer);
  _target = Math.max(_minY(), Math.min(_snaps()[0], targetY));
  _run();
}

;(function _initPhysPos() {
  const bh = window.innerHeight - 114;
  _physPos = Math.ceil(bh) + 70;
  _target  = _physPos;
  _applyPhysPos(_physPos);
}());

let _lastWinH = window.innerHeight;

window.addEventListener('resize', () => {
  const newH = window.innerHeight;
  _snapsCache = null;   // dimensions changed — recompute on next call

  if (_physPos !== null && _lastWinH > 0 && newH !== _lastWinH) {
    // Snap positions (HIDDEN ≈ innerH−44, BAR ≈ innerH−114) are fixed offsets
    // from the bottom, so preserve the distance-from-bottom for those.
    // For the free-float range (panel pulled up past BAR), scale proportionally
    // so it still covers the same fraction of the screen.
    const distFromBottom = _lastWinH - _physPos;
    const barDist = 114; // approximate distance of BAR snap from bottom

    if (distFromBottom <= barDist + 20) {
      // Near or below the BAR snap — keep same absolute offset from bottom
      _physPos = newH - distFromBottom;
    } else {
      // Free-floating above BAR — scale proportionally to preserve coverage fraction
      _physPos = Math.round((_physPos / _lastWinH) * newH);
    }
  }

  _lastWinH = newH;
  if (_physPos !== null) { _target = _physPos; _applyPhysPos(_physPos); }
});

// ── Media panel ───────────────────────────────────────────────────────────────

export function openMediaPanel() {
  if (_physPos === null) _physPos = _snaps()[0];
  state.mediaOpen = true;
  $('media-fullscreen').classList.add('open');
  $('media-pill')?.classList.add('hidden-pill');
  _nudgeTo(_snaps()[1]);
  // Resume viz loop if playing; the ResizeObserver handles the static repaint when paused.
  if (!player.paused) startVizLoop();
}

export function closeMediaPanel() {
  return;  // always open
  state.mediaOpen = false;
  _browserOpen    = false;
  $('media-fullscreen').classList.remove('open', 'browser-open');
  $('media-pill')?.classList.remove('hidden-pill');
  _nudgeTo(_snaps()[0]);
  stopVizLoop();
}

// ── Album browser ─────────────────────────────────────────────────────────────

let _browserOpen    = false;
let _browserView    = 'library'; // 'library' | 'album' | 'queue'
let _activeAlbumKey = null;

export function openBrowser() {
  _browserOpen = true;
  renderBrowser();
}

export function closeBrowser() {
  return;  // always open
  _browserOpen = false;
  $('media-fullscreen').classList.remove('browser-open');
  _nudgeTo(_snaps()[1]);
}

export function toggleBrowser() {
  _browserOpen ? closeBrowser() : openBrowser();
}

// Always open: the grid and the sidebar fill the window
queueMicrotask(() => {
  state.mediaOpen = true;
  _browserOpen = true;
  $('media-fullscreen').classList.add('open', 'browser-open');
  renderBrowser();
  if (!player.paused) startVizLoop();
});

// Called by library.js when albums update
window._onLibraryUpdate = () => { _albumIndex = null; syncTrack(); renderBrowser(); };  // the grid is always shown now

// ── Browser rendering ─────────────────────────────────────────────────────────

export function renderBrowser() {
  _syncBrowserTabs();
  _renderAlbumGrid(true);
  $('mp-browser').classList.add('docked');
}

function _syncBrowserTabs() {
  const hasLib  = hasLibrary();
  const tabsEl  = $('mp-browser-tabs');
  if (tabsEl) tabsEl.style.display = hasLib ? '' : 'none';

  const backEl = $('mp-browser-back');
  if (backEl) backEl.style.display = 'none';
  const barBack = $('mp-bar-back');
  if (barBack) barBack.style.display = 'none';

  if (!hasLib) _browserView = 'library';

  const libBtn = $('mp-btab-lib');
  if (libBtn) libBtn.classList.add('active');
}

/**
 * The grid: one sorted run of albums, no headings, so every row is full (19 Dec: "remove the grouping instead it
 * should be sorting so the grid is always full").
 */
const _SORTS = [['added', 'Recently added'], ['year', 'Year'], ['artist', 'Artist'], ['album', 'Album'], ['genre', 'Genre'], ['shuffle', 'Shuffle']];
const _OLD_SORTS = { date: 'year', title: 'album' };
let _sortBy = (() => { const v = localStorage.getItem('music_sort'); const id = _OLD_SORTS[v] || v; return _SORTS.some(([s]) => s === id) ? id : 'added'; })();
const _cmp = (a, b) => String(a || '').localeCompare(String(b || ''), undefined, { sensitivity: 'base', numeric: true });
const _noThe = s => String(s || '').trim().replace(/^the\s+/i, '');
/** An album's main artist: the first named ("Bones & Eddy Baker", "BONES feat. X" → Bones's group). */
const _mainArtist = a => String(a.artist || '').split(/\s+(?:&|x|feat\.?|ft\.?|with|vs\.?)\s+|\s*[;\/]\s*/i)[0].trim() || 'Unknown artist';
/** One spelling per artist however the tags write it: case, punctuation and spacing aside. */
const _artistGroup = name => name.toLowerCase().normalize('NFKD').replace(/[\u0300-\u036f]/g, '').replace(/[^\p{L}\p{N}]+/gu, '') || name.toLowerCase();
const _unknownArtist = a => /^unknown artist$/i.test(_mainArtist(a));
/** When an album came in: its newest song's. */
const _addedOf = a => (a.tracks || []).reduce((m, t) => Math.max(m, t.added || 0), 0);
// Shuffle: one order per pick (picking it again deals again)
let _deal = new Map();
const _dealt = a => { if (!_deal.has(a.key)) _deal.set(a.key, Math.random()); return _deal.get(a.key); };

const _byArtist = (a, b) => (_unknownArtist(a) - _unknownArtist(b)) || _cmp(_artistGroup(_noThe(_mainArtist(a))), _artistGroup(_noThe(_mainArtist(b))));
const _byYear = (a, b) => (!a.year - !b.year) || (b.year || 0) - (a.year || 0);
const _byAlbum = (a, b) => _cmp(_noThe(a.album), _noThe(b.album));
const _ORDER = {
  added:   (a, b) => _addedOf(b) - _addedOf(a) || _byArtist(a, b) || _byYear(a, b),
  year:    (a, b) => _byYear(a, b) || _byArtist(a, b) || _byAlbum(a, b),
  artist:  (a, b) => _byArtist(a, b) || (a.year || 0) - (b.year || 0) || _byAlbum(a, b),
  album:   (a, b) => _byAlbum(a, b) || _byArtist(a, b),
  genre:   (a, b) => (!a.genre - !b.genre) || _cmp(a.genre, b.genre) || _byArtist(a, b) || (a.year || 0) - (b.year || 0),
  shuffle: (a, b) => _dealt(a) - _dealt(b),
};
const _sorted = albums => albums.slice().sort(_ORDER[_sortBy]);

/** Lowercase, accents and punctuation aside: what search compares. */
const _fold = s => String(s ?? '').toLowerCase().normalize('NFKD').replace(/[\u0300-\u036f]/g, '').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

/**
 * The grid's top row, kept in view while the grid scrolls (19 Dec: "u have to scroll all the way to the top for
 * it"): the sort words, and the folders with refresh and + at the right. (Search is the title row's heading.)
 */
function _gridBar(withSorts = true) {
  const row = document.createElement('div');
  row.className = 'mp-sort-row';
  if (withSorts) {
    for (const [id, label] of _SORTS) {
      const b = document.createElement('button');
      b.className = 'mp-sort-btn' + (id === _sortBy ? ' on' : '');
      b.textContent = label;
      b.addEventListener('click', () => {
        if (_sortBy === id && id !== 'shuffle') return;
        if (id === 'shuffle') _deal = new Map();
        _sortBy = id;
        localStorage.setItem('music_sort', id);
        _renderAlbumGrid(true);
        $('mp-album-grid').scrollTop = 0;
      });
      row.appendChild(b);
    }
  }
  if (_sideFoot) { const gap = document.createElement('span'); gap.className = 'mp-sort-gap'; row.append(gap, _sideFoot); }
  return row;
}

function _renderAlbumGrid(docked = false) {
  const grid    = $('mp-album-grid');
  const list    = $('mp-track-list');
  const side    = $('mp-side-queue');
  if (!grid || !list) return;

  grid.style.display = 'grid';
  list.style.display = 'none';

  const albums = getAlbums();

  grid.innerHTML = '';
  if (!albums.length) {
    // No albums yet: the folders row alone (its + adds one), and a word under it
    const row = _gridBar(false);
    const said = document.createElement('div');
    said.className = 'mp-grid-empty';
    said.textContent = 'No albums yet. Add a music folder with the + above.';
    grid.append(row, said);
  } else {
    grid.appendChild(_gridBar());
    _sorted(albums).forEach(alb => {

      const card = document.createElement('div');
      card.className = 'mp-alb-card';
      card.dataset.artist = alb.artist || '';
      card.dataset.album  = alb.album  || '';
      card.dataset.find = _fold([alb.artist, alb.album, alb.genre, alb.year, ...(alb.tracks || []).map(t => t.title)].join(' '));
      card.innerHTML =
        `<div class="mp-alb-cover">` +
          (alb.cover
            ? `<img src="${alb.cover}" alt="" loading="lazy" decoding="async">`
            : `<span class="mp-alb-blank">${_BLANK_DISC}</span>`) +
        `</div>` +
        `<div class="mp-alb-name"><span class="mp-alb-title">${_esc(alb.album)}</span>${alb.year ? `<span class="mp-alb-year">${alb.year}</span>` : ''}</div>` +
        `<div class="mp-alb-artist">${alb.artist}</div>`;

      if (alb.cover) {
        const img = card.querySelector('img');
        img.addEventListener('error', () => { img.outerHTML = `<span class="mp-alb-blank">${_BLANK_DISC}</span>`; }, { once: true });
        img.addEventListener('load', () => {
          try {
            const c = document.createElement('canvas');
            c.width = 8; c.height = 8;
            const gc = c.getContext('2d', { willReadFrequently: true });
            gc.drawImage(img, 0, 0, 8, 8);
            const d = gc.getImageData(0, 0, 8, 8).data;
            let r = 0, g = 0, b = 0;
            for (let i = 0; i < d.length; i += 4) { r += d[i]; g += d[i+1]; b += d[i+2]; }
            const px = d.length / 4;
            const avg = (r + g + b) / (px * 3);
            const boost = 1.8;
            const cr = Math.min(255, Math.round((r / px - avg) * boost + avg));
            const cg = Math.min(255, Math.round((g / px - avg) * boost + avg));
            const cb = Math.min(255, Math.round((b / px - avg) * boost + avg));
            card.style.setProperty('--alb-glow', `rgba(${cr},${cg},${cb},0.55)`);
          } catch (_e) { /* cross-origin or decode failure */ }
        }, { once: true });
      }
      card.addEventListener('click', () => {
        if (_activeAlbumKey === alb.key) {
          _activeAlbumKey = null;
          _sideView = 'queue';
          const side = document.getElementById('mp-side-queue');
          if (side) _renderQueue(side);
        } else {
          _activeAlbumKey = alb.key;
          _sideView = 'album';
          _renderAlbumInSideQueue(alb);
        }
      });

      card.addEventListener('contextmenu', e => {
        e.preventDefault();
        e.stopPropagation();
        _openAlbumCtxMenu(e.clientX, e.clientY, alb);
      });

      grid.appendChild(card);
    });
    // Spacer: forces the scroll container to include bottom padding regardless
    // of cover size or grid column count
    const spacer = document.createElement('div');
    spacer.style.cssText = 'grid-column:1/-1;height:20px;flex-shrink:0;';
    grid.appendChild(spacer);
    _applyLibSearch(_lastLibQuery);
  }

  _renderSide(docked);
}

/** The sidebar alone: the Now Playing card and the list under it. */
function _renderSide(docked = true) {
  const side = $('mp-side-queue');
  if (side) {
    if (docked) {
      side.style.display = 'flex';
      if (_activeAlbumKey) {
        const albums = getAlbums();
        const alb = albums.find(a => a.key === _activeAlbumKey);
        if (alb) { _renderAlbumInSideQueue(alb); } else { _renderQueue(side); }
      } else {
        _renderQueue(side);
      }
    } else {
      side.style.display = 'none';
    }
  }
}

function _renderAlbumTracks(docked = false) {
  const grid    = $('mp-album-grid');
  const list    = $('mp-track-list');
  const side    = $('mp-side-queue');
  if (!grid || !list) return;

  grid.style.display = 'none';
  list.style.display = '';

  const albums = getAlbums();
  const alb    = albums.find(a => a.key === _activeAlbumKey);
  if (!alb) { _browserView = 'library'; renderBrowser(); return; }


  list.innerHTML = '';

  alb.tracks.forEach((track, i) => {
    const isActive = state.playlist.length &&
      state.playlist[state.trackIdx]?.name === track.title;
    const row = document.createElement('div');
    row.className = 'mp-tl-row' + (isActive ? ' active' : '');
    row.innerHTML =
      `<span class="mp-tl-num">${_esc(track.num || i + 1)}</span>` +
      `<span class="mp-tl-name">${_esc(track.title)}</span>`;
    row.addEventListener('click', () => _loadAlbumTrack(alb, i));
    row.addEventListener('contextmenu', e => { e.preventDefault(); e.stopPropagation(); _openTrackCtxMenu(e.clientX, e.clientY, alb.tracks[i]); });
    list.appendChild(row);
  });

  if (side) {
    if (docked) { side.style.display = 'flex'; _renderQueue(side); }
    else        { side.style.display = 'none'; }
  }
}

async function _loadAlbumTrack(alb, startIdx, skipRender = false) {
  // Resolve all file handles — resolveFile is async and must be awaited
  const resolved = await Promise.all(
    alb.tracks.map(async (t, i) => ({ t, f: await resolveFile(t.key), origIdx: i }))
  );
  const valid = resolved.filter(x => x.f);

  if (!valid.length) {
    // Files not yet loaded — re-render so the reconnect banner is visible
    _renderAlbumTracks();
    return;
  }

  let actualIdx = valid.findIndex(x => x.origIdx === startIdx);
  if (actualIdx < 0) actualIdx = 0;

  initAudioCtx();
  state.playlist = valid.map(({ t, f }) => ({
    url:  typeof f === 'string' ? f : URL.createObjectURL(f),
    name: t.title,
    file: typeof f === 'string' ? null : f,
    key:  t.key,  // needed for waveform cache lookup
    artist: alb.artist || '',
    album:  alb.album || '',
  }));
  // In Electron mode f is a file:// URL string — no File to save to IndexedDB
  const filesToSave = valid.map(x => x.f).filter(f => typeof f !== 'string');
  if (filesToSave.length) saveTracks(filesToSave);

  loadTrack(actualIdx);
  if (!skipRender) _renderAlbumTracks();
}

const _esc = t => String(t ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

const _ICON_BACK = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M15 18l-6-6 6-6"/></svg>';
const _ICON_PLAY = '<svg width="11" height="11" viewBox="0 0 24 24" fill="currentColor"><path d="M8 5v14l11-7z"/></svg>';
const _ICON_SHUFFLE = '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M16 3h5v5M4 20L21 3M21 16v5h-5M15 15l6 6M4 4l5 5"/></svg>';

/** One track row: number (bars while it plays) and title. */
function _trackRow({ num, title, active, played, dur, onClick, onContext }) {
  const row = document.createElement('div');
  row.className = 'mp-tl-row' + (active ? ' active' : '') + (played ? ' played' : '');
  row.innerHTML =
    `<span class="mp-tl-num">${active ? '<i class="mp-eq"><b></b><b></b><b></b></i>' : _esc(num)}</span>` +
    `<span class="mp-tl-name">${_esc(title)}</span>` +
    (dur ? `<span class="mp-tl-dur">${fmt(dur)}</span>` : '');
  row.addEventListener('click', onClick);
  row.addEventListener('contextmenu', e => { e.preventDefault(); e.stopPropagation(); onContext(e); });
  return row;
}


// ── Now Playing card (the old widget, July–Nov 2026): the playing song's cover,
// square and full-bleed at the sidebar's top, its title, artist and length over
// a scrim, a progress line along its bottom edge. Click: play/pause. Drag up or
// down: volume. Swipe left or right: previous or next.
let _npCard = null;

// Shuffle and repeat live in the queue's heading; while an album shows instead,
// they wait here (their code finds them by id, so they're never detached).
const _btnPark = document.createElement('div');
_btnPark.hidden = true;
document.body.appendChild(_btnPark);
function _parkQueueButtons() {}

// The sidebar: the Now Playing card, then a scrolling middle (the queue, an
// album, or the settings), then the library at its foot.
let _sideView = 'queue';      // 'queue' | 'album'
let _sideSettings = null;     // places.js: the settings, as one element
let _sideFoot = null;         // places.js: the library's folders and rows
let _sideSettingsOpen = null; // places.js: fills the settings head
export function setSidePlaces({ settings, foot }) { _sideSettings = settings; _sideFoot = foot; _btnPark.appendChild(settings); renderBrowser(); }

function _mountSide(head, body) {
  const side = $('mp-side-queue');
  side.style.display = 'flex';
  const scroll = document.createElement('div');
  scroll.className = 'mp-side-scroll';
  // The settings stay in the page while hidden (their code finds them by id)
  if (_sideSettings && body !== _sideSettings) _btnPark.appendChild(_sideSettings);
  if (head) scroll.append(head);
  if (body) scroll.append(body);
  side.replaceChildren(_npPaint(), scroll);  // the folders are at the top of the grid (7 Dec)
  return scroll;
}

// A cover that's missing or won't load: a record in thin lines, on a quiet tile (7 Dec: "a better default icon")
const _BLANK_DISC = '<svg class="mp-blank-disc" viewBox="0 0 48 48" fill="none" stroke="currentColor"><circle cx="24" cy="24" r="17" stroke-width="1.2"/><circle cx="24" cy="24" r="12.5" stroke-width=".6" opacity=".45"/><circle cx="24" cy="24" r="5.5" stroke-width="1.2"/><circle cx="24" cy="24" r="1.1" fill="currentColor" stroke="none"/></svg>';
const _NP_NOTE = `<span class="mp-alb-blank">${_BLANK_DISC}</span>`;
const _NP_PLAY = '<svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor"><path d="M8 5v14l11-7z"/></svg>';
const _NP_PAUSE = '<svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor"><rect x="6" y="5" width="4" height="14"/><rect x="14" y="5" width="4" height="14"/></svg>';

function _npProgress(pct) {
  const fill = _npCard?.querySelector('.np-seek-fill');
  if (fill) fill.style.transform = `scaleX(${Math.max(0, Math.min(1, pct / 100))})`;
  const dur = _npCard?.querySelector('.np-dur');
  if (dur && !isNaN(player.duration)) dur.textContent = fmt(player.duration);
}

function _npEnsure() {
  if (_npCard) return _npCard;
  const card = _npCard = document.createElement('div');
  card.className = 'np-cover';
  card.innerHTML =
    `<span class="np-cover-img">${_NP_NOTE}</span>` +
    `<span class="np-pp-overlay"><span class="np-pp-icon"></span></span>` +
    `<span class="np-feedback"></span>` +
    `<span class="np-cover-info">` +
      `<span class="np-track-wrap"><span class="np-track"></span></span>` +
      `<span class="np-meta-row"><span class="np-artist"></span><span class="np-dur"></span></span>` +
    `</span>` +
    `<div class="np-seek-track"><div class="np-seek-fill"></div></div>` +
    `<span class="np-modes"></span>`;
  const modes = card.querySelector('.np-modes');
  ['mp-shuffle-btn', 'mp-repeat-btn'].forEach(id => { const b = $(id); if (b) modes.appendChild(b); });
  modes.addEventListener('pointerdown', e => e.stopPropagation());

  const feedback = card.querySelector('.np-feedback');
  let fbTimer = null;
  const show = text => {
    feedback.textContent = text;
    feedback.classList.toggle('is-visible', !!text);
    clearTimeout(fbTimer);
    if (text) fbTimer = setTimeout(() => feedback.classList.remove('is-visible'), 900);
  };

  let drag = null;
  card.addEventListener('pointerdown', e => {
    if (e.button !== 0 || !state.playlist.length || e.target.closest('.np-modes')) return;
    drag = { id: e.pointerId, x: e.clientX, y: e.clientY, vol: Number(state.vol ?? 100), axis: null };
    card.setPointerCapture(e.pointerId);
  });
  card.addEventListener('pointermove', e => {
    if (!drag || e.pointerId !== drag.id) return;
    const dx = e.clientX - drag.x, dy = e.clientY - drag.y;
    if (!drag.axis && Math.hypot(dx, dy) >= 8) {
      drag.axis = Math.abs(dx) > Math.abs(dy) ? 'x' : 'y';
      card.classList.add('is-dragging');
    }
    if (drag.axis === 'y') {
      const v = Math.round(Math.min(100, Math.max(0, drag.vol - dy / card.clientHeight * 100)));
      setVolume(v); save();
      show(`Volume ${v}%`);
    } else if (drag.axis === 'x') {
      show(Math.abs(dx) < 48 ? '' : dx < 0 ? 'Previous' : 'Next');
    }
  });
  const end = e => {
    if (!drag || e.pointerId !== drag.id) return;
    const { axis, x } = drag;
    drag = null;
    card.classList.remove('is-dragging');
    if (!axis) { togglePlay(); return; }
    if (axis === 'x') {
      const dx = e.clientX - x;
      if (dx <= -48) $('mp-prev-btn').click();
      else if (dx >= 48) $('mp-next-btn').click();
    }
  };
  card.addEventListener('pointerup', end);
  card.addEventListener('pointercancel', e => { if (drag && e.pointerId === drag.id) { drag = null; card.classList.remove('is-dragging'); } });
  card.addEventListener('contextmenu', e => {
    e.preventDefault(); e.stopPropagation();
    const t = state.playlist[state.trackIdx];
    if (t) _openTrackCtxMenu(e.clientX, e.clientY, { title: t.name, key: t.key || null, url: t.url });
  });
  return card;
}

/** The album holding a song, by a look-up kept per song (the library is ~2,000 songs; no sorting). */
let _albumIndex = null, _albumIndexOf = null;
function _albumOf(key) {
  const albums = state.library.albums;
  if (_albumIndexOf !== albums || !_albumIndex) {
    _albumIndex = new Map();
    for (const [k, a] of Object.entries(albums)) for (const t of a.tracks || []) _albumIndex.set(t.key, { key: k, ...a });
    _albumIndexOf = albums;
  }
  return _albumIndex.get(key) || null;
}

function _npPaint() {
  const card = _npEnsure();
  const t = state.playlist[state.trackIdx];
  const alb = t?.key ? _albumOf(t.key) : null;
  const img = card.querySelector('.np-cover-img');
  const cover = alb?.cover || null;
  // The same album's next song keeps the picture shown: nothing read or decoded again
  const want = alb?.key || t?.key || '';
  if (img.dataset.track !== want) {
    img.dataset.track = want;
    img.innerHTML = cover ? `<img src="${cover}" alt="" decoding="async">` : _NP_NOTE;
    img.querySelector('img')?.addEventListener('error', () => { if (img.dataset.track === want) img.innerHTML = _NP_NOTE; }, { once: true });
    // Then the album's picture at full size (from this song's file), swapped in once it has decoded
    if (t?.key) import('./library.js').then(lib => lib.fullCover(t.key, want)).then(url => {
      if (!url || img.dataset.track !== want) return;
      const full = new Image();
      full.alt = '';
      full.decoding = 'async';
      full.onload = () => { if (img.dataset.track === want) img.replaceChildren(full); };
      full.src = url;
    }).catch(() => {});
  }
  const track = card.querySelector('.np-track');
  track.textContent = t ? t.name : 'Nothing playing';
  track.classList.toggle('np-empty', !t);
  card.querySelector('.np-artist').textContent = t ? (t.artist || alb?.artist || '') : 'Pick an album below';
  card.classList.toggle('np-inert', !t);
  card.classList.toggle('is-playing', !player.paused);
  const pp = card.querySelector('.np-pp-icon');
  if (!pp.firstChild) pp.innerHTML = `<i class="np-i-play">${_NP_PLAY}</i><i class="np-i-pause">${_NP_PAUSE}</i>`;
  // The title slides only when it doesn't fit
  requestAnimationFrame(() => {
    const wrap = card.querySelector('.np-track-wrap');
    const over = track.scrollWidth - wrap.clientWidth;
    wrap.classList.toggle('is-sliding', over > 2);
    wrap.style.setProperty('--np-marquee-dist', `${Math.max(0, over)}px`);
  });
  if (!isNaN(player.duration) && player.duration) _npProgress(player.currentTime / player.duration * 100);
  else { card.querySelector('.np-dur').textContent = ''; _npProgress(0); }
  return card;
}

function _renderAlbumInSideQueue(alb) {
  const side = $('mp-side-queue');
  if (!side) return;

  const head = document.createElement('div');
  head.className = 'mp-queue-header mp-list-head';
  const count = alb.tracks.length + ' track' + (alb.tracks.length !== 1 ? 's' : '');
  // The playing album needs no way back nor a Play; another album has both
  const isPlaying = _albumOf(state.playlist[state.trackIdx]?.key)?.key === alb.key;
  head.classList.toggle('is-playing-album', isPlaying);
  head.innerHTML =
    (isPlaying ? '' : `<button class="mp-side-icon" data-act="back" title="Back to what's playing">${_ICON_BACK}</button>`) +
    `<span class="mp-list-text"><span class="mp-queue-title">${_esc(alb.album)}</span>` +
    `<span class="mp-queue-count">${_esc(alb.artist)}${alb.artist ? ' · ' : ''}${count}</span></span>` +
    (isPlaying ? '' : `<button class="mp-side-icon" data-act="play" title="Play this album">${_ICON_PLAY}</button>`);
  head.addEventListener('click', e => {
    const act = e.target.closest('button')?.dataset.act;
    if (!act) return;
    e.stopPropagation();
    if (act === 'back') { _activeAlbumKey = null; _sideView = 'queue'; _renderQueue(side); }
    else if (act === 'play') _loadAlbumTrack(alb, 0, true).then(() => _renderAlbumInSideQueue(alb));
  });

  const list = document.createElement('div');
  list.className = 'mp-side-list';
  const current = state.playlist[state.trackIdx];
  alb.tracks.forEach((track, i) => {
    const active = !!current && (current.key ? current.key === track.key : current.name === track.title);
    list.appendChild(_trackRow({
      num: track.num || i + 1, title: track.title, active, dur: track.dur,
      onClick: () => _loadAlbumTrack(alb, i, true).then(() => _renderAlbumInSideQueue(alb)),
      onContext: e => _openTrackCtxMenu(e.clientX, e.clientY, alb.tracks[i]),
    }));
  });
  _mountSide(head, list);
  _fillDurations(alb);
}

/** The album's song lengths (fs-bridge.js reads their headers), kept in the library; the list redrawn once known. */
const _durAsked = new Set();
function _fillDurations(alb) {
  const missing = alb.tracks.filter(t => t.dur === undefined && t.key);
  if (!missing.length || _durAsked.has(alb.key) || !window.electronFS?.durations) return;
  _durAsked.add(alb.key);
  const paths = missing.map(t => getFilePath(t.key));
  window.electronFS.durations(paths).then(list => {
    const stored = state.library.albums[alb.key];
    missing.forEach((t, i) => {
      t.dur = list[i] ?? null;
      const same = stored?.tracks?.find(x => x.key === t.key);
      if (same) same.dur = t.dur;
    });
    saveLibraryMeta(state.library.albums, state.library.folders);
    if (_sideView === 'album' ? _activeAlbumKey === alb.key : _albumOf(state.playlist[state.trackIdx]?.key)?.key === alb.key) _renderSide();
  }).catch(() => { _durAsked.delete(alb.key); });
}

function _renderQueue(container) {
  const side = $('mp-side-queue');
  if (!side) return;
  // The playing album, as an album opened from the grid shows (7 Dec: "just default to the album of whatever is playing")
  const playing = _albumOf(state.playlist[state.trackIdx]?.key);
  if (playing) { _renderAlbumInSideQueue(playing); return; }
  const n = state.playlist.length;
  const head = document.createElement('div');
  head.className = 'mp-queue-header';
  head.innerHTML = `<span class="mp-queue-title">Up next</span>` +
    (n ? `<span class="mp-queue-count">${state.trackIdx + 1} / ${n}</span>` : '');

  let body;
  if (!n) {
    body = document.createElement('div');
    body.className = 'mp-queue-empty';
    body.textContent = 'Nothing queued yet.';
  } else {
    body = document.createElement('div');
    body.className = 'mp-side-list';
    state.playlist.forEach((track, i) => {
      body.appendChild(_trackRow({
        num: i + 1, title: track.name, active: i === state.trackIdx, played: i < state.trackIdx,
        onClick: () => loadTrack(i),
        onContext: e => _openTrackCtxMenu(e.clientX, e.clientY, { title: track.name, key: track.key || null, url: track.url }),
      }));
    });
  }
  _mountSide(head, body);
  const activeRow = body.querySelector?.('.active');
  if (activeRow) requestAnimationFrame(() => activeRow.scrollIntoView({ block: 'nearest' }));
}

export function toggleMediaPanel() {
  state.mediaOpen ? closeMediaPanel() : openMediaPanel();
}

// ── Scrollbar API — exposes physics position for side scrollbar ───────────────

/** Returns current physics Y (translateY value of #media-fullscreen). */
export function getMediaPhysPos() { return _physPos; }

/**
 * Directly set position during a drag gesture (no spring — raw).
 * Caller is responsible for clamping to [_minY(), _snaps()[0]].
 */
export function setMediaPhysDirect(y) {
  const [HIDDEN] = _snaps();
  const minY     = _minY();
  _physPos = Math.max(minY, Math.min(HIDDEN, y));
  _physVel = 0;
  _target  = _physPos;
  if (_physRaf) { cancelAnimationFrame(_physRaf); _physRaf = null; }
  _applyPhysPos(_physPos);
  _syncFromPos(_physPos);
}

/** Snap to nearest snap point after a drag ends. */
export function snapMediaNearest() {
  const [HIDDEN, BAR] = _snaps();
  const minY          = _minY();
  if (_physPos === null) return;
  // Pick closest snap: minY (fully open), BAR, HIDDEN
  const snaps   = [minY, BAR, HIDDEN];
  const closest = snaps.reduce((a, b) => Math.abs(b - _physPos) < Math.abs(a - _physPos) ? b : a);
  _nudgeTo(closest);
}

/** Returns [minY, BAR, HIDDEN] for scrollbar range calculations. */
export function getMediaSnapRange() {
  const [HIDDEN, BAR] = _snaps();
  return [_minY(), BAR, HIDDEN];
}

/** Nudge panel to the BAR snap point (player bar visible, browser closed). */
export function nudgeToBar() {
  const [, BAR] = _snaps();
  _nudgeTo(BAR);
}

// ── Seek — direct position calculation (fixes click-to-start bug) ─────────────
// We bypass the range input's built-in value mapping entirely and compute
// playback position directly from the pointer's clientX vs. the track rect.

let _seeking = false;

function _doSeek(clientX) {
  if (!player.duration) return;
  const rect = $('mp-seek-track').getBoundingClientRect();
  const pct  = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
  player.currentTime       = player.duration * pct;
  $('mp-seek-input').value = pct * 100;
  updateProgress();
}

// Disable the range input's own pointer handling so it can't interfere
;(function disableRangePointer() {
  const inp = $('mp-seek-input');
  if (inp) inp.style.pointerEvents = 'none';
}());

$('mp-seek-track').addEventListener('mousedown', e => {
  if (e.button !== 0) return;
  e.stopPropagation();
  _seeking = true;
  _doSeek(e.clientX);
});

document.addEventListener('mousemove', e => {
  if (_seeking) _doSeek(e.clientX);
});

document.addEventListener('mouseup', () => { _seeking = false; });

// Touch support
$('mp-seek-track').addEventListener('touchstart', e => {
  e.preventDefault();
  _seeking = true;
  _doSeek(e.touches[0].clientX);
}, { passive: false });

document.addEventListener('touchmove', e => {
  if (_seeking && e.touches[0]) _doSeek(e.touches[0].clientX);
}, { passive: true });

document.addEventListener('touchend', () => { _seeking = false; });

// ── Event listeners ───────────────────────────────────────────────────────────

$('music-upload').addEventListener('change', async e => {
  window._mediaPickerOpen = false;
  const files = Array.from(e.target.files);
  if (!files.length) return;

  initAudioCtx();

  state.playlist = files.map(f => ({
    url:  URL.createObjectURL(f),
    name: f.name.replace(/\.[^/.]+$/, ''),
    file: f,
  }));

  saveTracks(files);   // stores File references (not data copies) for session restore
  state.trackIdx = 0;
  state.trackPos = 0;
  save();

  await decodeWaveform(files[0]);
  loadTrack(0);
  renderBrowser();
});

// ── Disc click → load files ───────────────────────────────────────────────────
$('mp-album-art-wrap').addEventListener('click', e => {
  e.stopPropagation();
  initAudioCtx();
  window._mediaPickerOpen = true;
  setTimeout(() => { window._mediaPickerOpen = false; }, 3000);
  $('music-upload').click();
});

// ── Library search ─────────────────────────────────────────────────────────────
// The title row's heading is the search (19 Dec: "the search box be the header in the nav bar ... don't actually make
// it a box"): click the song's name (or Ctrl+F, or /) and it becomes the search, in the same type. Every word must
// match the start of a word in an album's artist, name, genre, year or songs. Esc clears it; left empty, the song's
// name comes back.
let _lastLibQuery = '';
const _headMeta = $('mp-track-meta');
const _headFind = document.createElement('input');
_headFind.id = 'mp-grid-search';
_headFind.className = 'mp-head-search';
_headFind.type = 'text';
_headFind.placeholder = 'Search your music';
_headFind.spellcheck = false;
_headFind.autocomplete = 'off';
_headMeta?.appendChild(_headFind);

function _openLibSearch() {
  if (!_headMeta) return;
  _headMeta.classList.add('searching');
  _headFind.focus();
  _headFind.select();
}
function _closeLibSearch() {
  if (!_lastLibQuery.trim()) _headMeta?.classList.remove('searching');
}
_headFind.addEventListener('input', () => { _lastLibQuery = _headFind.value; _applyLibSearch(_lastLibQuery); });
_headFind.addEventListener('blur', _closeLibSearch);
_headFind.addEventListener('click', e => e.stopPropagation());
_headFind.addEventListener('keydown', e => {
  e.stopPropagation();
  if (e.key === 'Escape') { _headFind.value = ''; _lastLibQuery = ''; _applyLibSearch(''); _headMeta?.classList.remove('searching'); _headFind.blur(); }
  if (e.key === 'Enter') { const first = [...document.querySelectorAll('#mp-album-grid .mp-alb-card')].find(c => c.style.display !== 'none'); first?.click(); }
});

$('mp-track-name')?.addEventListener('click', e => { e.stopPropagation(); _openLibSearch(); });
$('mp-track-sub')?.addEventListener('click', e => { e.stopPropagation(); _openLibSearch(); });

document.addEventListener('keydown', e => {
  const typing = /^(INPUT|TEXTAREA|SELECT)$/.test(document.activeElement?.tagName) || document.activeElement?.isContentEditable;
  if (((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'f') || (e.key === '/' && !typing)) {
    e.preventDefault();
    _openLibSearch();
  }
});

function _applyLibSearch(query) {
  const grid = $('mp-album-grid');
  if (!grid) return;
  const words = _fold(query).split(' ').filter(Boolean);
  let shown = 0;
  grid.querySelectorAll('.mp-alb-card').forEach(card => {
    const hay = ' ' + (card.dataset.find || '') + ' ';
    // A word matches the start of a word in the album's text ("beat" finds "The Beatles", not "upbeat")
    const ok = words.every(w => hay.includes(' ' + w));
    card.style.display = ok ? '' : 'none';
    if (ok) shown++;
  });
  let none = grid.querySelector('.mp-search-none');
  if (words.length && !shown) {
    if (!none) { none = document.createElement('div'); none.className = 'mp-search-none'; grid.querySelector('.mp-sort-row')?.after(none); }
    none.textContent = 'Nothing matches';
  } else none?.remove();
}

// media-pill (titlebar trigger) was removed — toggleMediaPanel() is still
// exported below in case another UI element (e.g. album click, hotkey) opens the panel.

$('mp-pp-main').addEventListener('click', e => { e.stopPropagation(); togglePlay(); });

$('mp-prev-btn').addEventListener('click', e => {
  e.stopPropagation();
  if (state.playlist.length) {
    if (player.currentTime > 3) { player.currentTime = 0; }
    else loadTrack((state.trackIdx - 1 + state.playlist.length) % state.playlist.length);
  }
});

$('mp-next-btn').addEventListener('click', e => {
  e.stopPropagation();
  if (state.playlist.length) loadTrack(getNextIndex());
});

$('mp-shuffle-btn').addEventListener('click', e => {
  e.stopPropagation();
  state.shuffleOn = !state.shuffleOn;
  updateShuffleBtn();
  save();
});

$('mp-repeat-btn').addEventListener('click', e => {
  e.stopPropagation();
  state.repeatMode = state.repeatMode === 'none' ? 'all'
                   : state.repeatMode === 'all'  ? 'one'
                   : 'none';
  updateRepeatBtn();
  save();
});

$('mp-mute-btn').addEventListener('click', e => {
  e.stopPropagation();
  const v = parseFloat($('mp-vol-input').value);
  setVolume(v > 0 ? 0 : 100);
});

// ── Volume bar — direct position calculation (same fix as seek bar) ───────────

let _volDragging = false;

function _doVolume(clientX) {
  const rect = $('mp-vol-track').getBoundingClientRect();
  const pct  = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
  setVolume(pct * 100);
}

;(function disableVolRangePointer() {
  const inp = $('mp-vol-input');
  if (inp) inp.style.pointerEvents = 'none';
}());

$('mp-vol-track').addEventListener('mousedown', e => {
  if (e.button !== 0) return;
  e.stopPropagation();
  _volDragging = true;
  _doVolume(e.clientX);
});

document.addEventListener('mousemove', e => {
  if (_volDragging) _doVolume(e.clientX);
});

document.addEventListener('mouseup', () => { _volDragging = false; });

$('mp-vol-track').addEventListener('touchstart', e => {
  e.preventDefault();
  _volDragging = true;
  _doVolume(e.touches[0].clientX);
}, { passive: false });

document.addEventListener('touchmove', e => {
  if (_volDragging && e.touches[0]) _doVolume(e.touches[0].clientX);
}, { passive: true });

document.addEventListener('touchend', () => { _volDragging = false; });

$('mp-vol-input').addEventListener('input', e => setVolume(e.target.value));

player.addEventListener('timeupdate', updateProgress);
player.onended = () => loadTrack(getNextIndex());

// ── Persist playback position ─────────────────────────────────────────────────

player.addEventListener('pause', () => {
  state.trackPos = player.currentTime;
  save();
});

// Save position when the page is closed/refreshed
window.addEventListener('beforeunload', () => {
  state.trackPos = player.currentTime;
  save();
});

// Periodic autosave every 5 s while playing — catches crashes and force-quits
setInterval(() => {
  if (!player.paused && player.currentTime > 0) {
    state.trackPos = player.currentTime;
    save();
  }
}, 5000);

// ── Restore persisted playlist ────────────────────────────────────────────────
// File objects stored in IndexedDB are references to local files, not data copies.

export function restorePlaylist(files, trackIdx, trackPos) {
  if (!files || !files.length) return;

  state.playlist = files.map(f => ({
    url:  URL.createObjectURL(f),
    name: f.name.replace(/\.[^/.]+$/, ''),
    file: f,
  }));

  const idx = Math.min(trackIdx || 0, state.playlist.length - 1);
  state.trackIdx = idx;
  syncTrack();
  player.src = state.playlist[idx].url;

  if (trackPos > 0) {
    player.addEventListener('loadedmetadata', function onMeta() {
      player.removeEventListener('loadedmetadata', onMeta);
      player.currentTime = trackPos;
      updateProgress();
    });
  }

  if (state.playlist[idx].file) _pendingWaveformFile = state.playlist[idx].file;
  renderBrowser();
}

/**
 * After reconnectFolders() has rebuilt _electronFiles, find the album that
 * contains the saved trackKey, reconstruct the playlist, and seek to the
 * saved position — without auto-playing.
 */
export async function restoreLibraryTrack(trackKey, trackPos) {
  const { getAlbums, resolveFile } = await import('./library.js');
  const albums = getAlbums();

  // Find which album owns this key
  const alb = albums.find(a => a.tracks.some(t => t.key === trackKey));
  if (!alb) return;

  const resolved = await Promise.all(
    alb.tracks.map(async (t) => ({ t, f: await resolveFile(t.key) }))
  );
  const valid = resolved.filter(x => x.f);
  if (!valid.length) return;

  const targetIdx = valid.findIndex(x => x.t.key === trackKey);
  if (targetIdx < 0) return;

  state.playlist = valid.map(({ t, f }) => ({
    url:  typeof f === 'string' ? f : URL.createObjectURL(f),
    name: t.title,
    file: typeof f === 'string' ? null : f,
    key:  t.key,
    artist: alb.artist || '',
    album:  alb.album || '',
  }));

  state.trackIdx = targetIdx;
  state.trackKey = trackKey;
  syncTrack();
  player.src = state.playlist[targetIdx].url;

  // Decode waveform for the restored track
  const restoredTrack = state.playlist[targetIdx];
  if (restoredTrack.file) decodeWaveform(restoredTrack.file, restoredTrack.key || null);
  else if (window.electronFS && restoredTrack.url) decodeWaveform(restoredTrack.url, restoredTrack.key || null);

  // Seek to saved position but do NOT auto-play — let user resume manually
  if (trackPos > 0) {
    player.addEventListener('loadedmetadata', function onMeta() {
      player.removeEventListener('loadedmetadata', onMeta);
      player.currentTime = trackPos;
      updateProgress();
    });
  }

  renderBrowser();
}

// ── Scroll → physics ──────────────────────────────────────────────────────────

// ── Album right-click context menu ────────────────────────────────────────────

let _ctxAlb = null; // album the menu was opened on
const _albCtxEl = document.getElementById('alb-ctx-menu');

let _albCtxOpenTime = 0;

function _openAlbumCtxMenu(x, y, alb) {
  _ctxAlb = alb;
  _albCtxOpenTime = Date.now();
  fillAlbumEditor(alb);

  // Populate info line
  const infoEl = $('alb-ctx-info-text');
  if (infoEl) infoEl.textContent = `${alb.artist}  ·  ${alb.tracks.length} track${alb.tracks.length !== 1 ? 's' : ''}`;
  const labelsEl = $('alb-ctx-labels-text');
  if (labelsEl) labelsEl.textContent = document.body.classList.contains('album-labels-hidden') ? 'Show names under covers' : 'Hide names under covers';

  // Position — flip if near edges
  _albCtxEl.style.cssText = 'left:0;top:0;visibility:hidden';
  _albCtxEl.classList.add('visible');
  const w = _albCtxEl.offsetWidth, h = _albCtxEl.offsetHeight;
  _albCtxEl.style.left = (x + w > innerWidth  - 8 ? x - w : x) + 'px';
  _albCtxEl.style.top  = (y + h > innerHeight - 8 ? y - h : y) + 'px';
  _albCtxEl.style.visibility = '';
}

// Names under the covers: on or off for the whole grid (the old Settings' "Labels")
$('alb-ctx-labels')?.addEventListener('mousedown', e => {
  e.preventDefault();
  _albCtxOpenTime = 0;
  _closeAlbumCtxMenu();
  const toggle = $('album-labels-toggle');
  if (!toggle) return;
  toggle.checked = !toggle.checked;
  toggle.dispatchEvent(new Event('change', { bubbles: true }));
});

function _closeAlbumCtxMenu() {
  if (!_albCtxEl) return;
  if (Date.now() - _albCtxOpenTime < 80) return;
  _albCtxEl.classList.remove('visible');
  _ctxAlb = null;
}

document.addEventListener('click', e => {
  if (_albCtxEl && !_albCtxEl.contains(e.target)) _closeAlbumCtxMenu();
  if (_trkCtxEl && !_trkCtxEl.contains(e.target)) _closeTrackCtxMenu();
});
document.addEventListener('contextmenu', e => {
  // Close both menus unless the event is inside them
  if (!_albCtxEl?.contains(e.target)) _closeAlbumCtxMenu();
  if (!_trkCtxEl?.contains(e.target)) _closeTrackCtxMenu();
});
document.addEventListener('keydown', e => {
  if (e.key === 'Escape') { _closeAlbumCtxMenu(); _closeTrackCtxMenu(); }
});

// Capture-phase: close album/track context menus on any click inside media panel
$('media-fullscreen').addEventListener('click', e => {
  if (_albCtxEl?.classList.contains('visible') && !_albCtxEl.contains(e.target)) _closeAlbumCtxMenu();
  if (_trkCtxEl?.classList.contains('visible') && !_trkCtxEl.contains(e.target)) _closeTrackCtxMenu();
}, { capture: true });

// Play Album
$('alb-ctx-play').addEventListener('mousedown', e => {
  e.preventDefault();
  const alb = _ctxAlb; _closeAlbumCtxMenu();
  if (alb) _loadAlbumTrack(alb, 0);
});

// Add to Queue
$('alb-ctx-queue').addEventListener('mousedown', async e => {
  e.preventDefault();
  const alb = _ctxAlb; _closeAlbumCtxMenu();
  if (!alb?.tracks?.length) return;
  const resolved = await Promise.all(
    alb.tracks.map(async t => ({ t, f: await resolveFile(t.key) }))
  );
  const valid = resolved.filter(x => x.f);
  if (!valid.length) return;
  const newTracks = valid.map(({ t, f }) => ({
    url:  typeof f === 'string' ? f : URL.createObjectURL(f),
    name: t.title,
    file: typeof f === 'string' ? null : f,
    key:  t.key,
  }));
  state.playlist.push(...newTracks);
  syncTrack();
  renderBrowser();
});

// Copy folder path
$('alb-ctx-copy-path')?.addEventListener('mousedown', e => {
  e.preventDefault();
  const alb = _ctxAlb; _closeAlbumCtxMenu();
  if (!alb?.tracks?.length) return;
  const filePath = getFilePath(alb.tracks[0].key);
  if (!filePath) return;
  const dir = filePath.replace(/[/\\][^/\\]+$/, '');
  navigator.clipboard.writeText(dir).catch(() => {});
});

// Show in Explorer / Finder
$('alb-ctx-show-folder').addEventListener('mousedown', e => {
  e.preventDefault();
  const alb = _ctxAlb; _closeAlbumCtxMenu();
  if (!alb?.tracks?.length) return;
  const filePath = getFilePath(alb.tracks[0].key);
  if (filePath && window.electronFS?.showItemInFolder) {
    window.electronFS.showItemInFolder(filePath);
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// ── Track right-click context menu ────────────────────────────────────────────

let _ctxTrack = null;
const _trkCtxEl = document.getElementById('trk-ctx-menu');

function _openTrackCtxMenu(x, y, track) {
  if (!_trkCtxEl) return;
  _ctxTrack = track;
  fillTrackEditor(track);

  const titleEl = $('trk-ctx-title');
  if (titleEl) titleEl.textContent = track.title || track.name || 'Track';

  _trkCtxEl.style.cssText = 'left:0;top:0;visibility:hidden';
  _trkCtxEl.classList.add('visible');
  const w = _trkCtxEl.offsetWidth, h = _trkCtxEl.offsetHeight;
  _trkCtxEl.style.left = (x + w > innerWidth  - 8 ? x - w : x) + 'px';
  _trkCtxEl.style.top  = (y + h > innerHeight - 8 ? y - h : y) + 'px';
  _trkCtxEl.style.visibility = '';
}

function _closeTrackCtxMenu() {
  if (_trkCtxEl) _trkCtxEl.classList.remove('visible');
  _ctxTrack = null;
}

$('trk-ctx-play').addEventListener('mousedown', e => {
  e.preventDefault();
  const t = _ctxTrack; _closeTrackCtxMenu();
  if (!t) return;
  if (t.key) {
    // Library track — find its album and load from there
    const alb = getAlbums().find(a => a.tracks.some(tr => tr.key === t.key));
    if (alb) {
      const idx = alb.tracks.findIndex(tr => tr.key === t.key);
      _loadAlbumTrack(alb, idx);
      return;
    }
  }
  // Fallback: find in current playlist by name/url
  const idx = state.playlist.findIndex(p => (t.key && p.key === t.key) || p.name === (t.title || t.name));
  if (idx >= 0) loadTrack(idx);
});

$('trk-ctx-queue').addEventListener('mousedown', async e => {
  e.preventDefault();
  const t = _ctxTrack; _closeTrackCtxMenu();
  if (!t?.key) return;
  const f = await resolveFile(t.key);
  if (!f) return;
  state.playlist.push({
    url:  typeof f === 'string' ? f : URL.createObjectURL(f),
    name: t.title,
    file: typeof f === 'string' ? null : f,
    key:  t.key,
  });
  syncTrack();
  renderBrowser();
});

$('trk-ctx-copy-path')?.addEventListener('mousedown', e => {
  e.preventDefault();
  const t = _ctxTrack; _closeTrackCtxMenu();
  if (!t) return;
  const filePath = t.key ? getFilePath(t.key) : null;
  const text = filePath || t.url || '';
  if (text) navigator.clipboard.writeText(text).catch(() => {});
});

$('trk-ctx-show').addEventListener('mousedown', e => {
  e.preventDefault();
  const t = _ctxTrack; _closeTrackCtxMenu();
  if (!t?.key) return;
  const filePath = getFilePath(t.key);
  if (filePath && window.electronFS?.showItemInFolder) {
    window.electronFS.showItemInFolder(filePath);
  }
});

// ─────────────────────────────────────────────────────────────────────────────

// (The wheel no longer moves a dock.)

// Drag handle click → toggle
// Browser tab switches
$('mp-btab-lib').addEventListener('click', e => {
  e.stopPropagation();
  _browserView    = 'library';
  _activeAlbumKey = null;
  renderBrowser();
});

// Back button → album grid
$('mp-browser-back').addEventListener('click', e => {
  e.stopPropagation();
  _browserView    = 'library';
  _activeAlbumKey = null;
  renderBrowser();
});

$('mp-bar-back').addEventListener('click', e => {
  e.stopPropagation();
  _browserView    = 'library';
  _activeAlbumKey = null;
  renderBrowser();
});

// Touch swipe up on player bar → open, swipe down → close
let _touchStartY = null;
$('media-panel').addEventListener('touchstart', e => {
  _touchStartY = e.touches[0].clientY;
}, { passive: true });

$('media-panel').addEventListener('touchend', e => {
  if (_touchStartY === null) return;
  const dy = _touchStartY - e.changedTouches[0].clientY;
  if (dy > 20)       openBrowser();
  else if (dy < -20) closeBrowser();
  _touchStartY = null;
}, { passive: true });

// ── Album grid scroll optimisation ───────────────────────────────────────────
// While the grid is scrolling, disable card hover transitions to avoid
// per-card paint during fast scroll. Class is removed 150ms after scroll stops.
;(function _initGridScrollFreeze() {
  const grid = $('mp-album-grid');
  if (!grid) return;
  let _scrollTimer = null;
  grid.addEventListener('scroll', () => {
    grid.classList.add('is-scrolling');
    clearTimeout(_scrollTimer);
    _scrollTimer = setTimeout(() => grid.classList.remove('is-scrolling'), 150);
  }, { passive: true });
}());

// ═════════════════════════════════════════════════════════════════════════════
// ── Background from Cover Art ─────────────────────────────────────────────────
// ═════════════════════════════════════════════════════════════════════════════

let _bgCoverEnabled  = false;
let _bgCoverOriginal = null;   // the inline backgroundImage before we took over

/** Read persisted setting on startup */
;(function _initBgCoverToggle() {
  // The album's cover behind the player until you choose otherwise
  _bgCoverEnabled = localStorage.getItem('atmos_bg_cover') !== '0';
  const toggle = document.getElementById('bg-cover-art-toggle');
  const hint   = document.getElementById('bg-cover-art-hint');
  if (toggle) {
    toggle.checked = _bgCoverEnabled;
    if (hint) hint.style.display = _bgCoverEnabled ? 'block' : 'none';

    toggle.addEventListener('change', e => {
      e.stopPropagation();
      _bgCoverEnabled = e.target.checked;
      localStorage.setItem('atmos_bg_cover', _bgCoverEnabled ? '1' : '0');
      if (hint) hint.style.display = _bgCoverEnabled ? 'block' : 'none';

      if (_bgCoverEnabled) {
        // Immediately apply cover for the currently playing track
        const key = state.trackKey || (state.playlist[state.trackIdx]?.key ?? null);
        _maybeUpdateBgFromCover(key);
      } else {
        // Restore the original wallpaper
        _restoreOriginalBg();
      }
    });
    toggle.closest('.vis-row, .sd-row')?.addEventListener('click', e => e.stopPropagation());
  }
}());

/**
 * If cover-bg mode is on, find the album for `trackKey`, take its cover data URL,
 * upscale it to a blurred full-screen bg, and pass it to setBgFromDataUrl.
 * If the track has no cover art, does nothing (keeps current bg).
 */
function _maybeUpdateBgFromCover(trackKey) {
  if (!_bgCoverEnabled) return;
  if (!trackKey) return;

  const alb = getAlbums().find(a => a.tracks.some(t => t.key === trackKey));
  if (!alb?.cover) return;

  // Lazily snapshot the original background so we can restore it later
  if (!_bgCoverOriginal) {
    const bgEl = document.getElementById('parallax-bg');
    _bgCoverOriginal = bgEl ? bgEl.style.backgroundImage : null;
  }

  // Upscale the 200px thumbnail to a full canvas so the bg doesn't look tiny
  _upscaleCoverForBg(alb.cover).then(url => {
    import('./ui.js').then(({ setBgFromDataUrl }) => setBgFromDataUrl(url));
  });
}

/** Re-apply cover art background — call after library has loaded. */
export function reapplyCoverBg() {
  if (!_bgCoverEnabled) return;
  const key = state.trackKey || (state.playlist[state.trackIdx]?.key ?? null);
  if (key) _maybeUpdateBgFromCover(key);
}

/** Restore the wallpaper that was in place before cover-bg mode took over. */
function _restoreOriginalBg() {
  const bgEl = document.getElementById('parallax-bg');
  if (!bgEl) return;
  if (_bgCoverOriginal !== null) {
    bgEl.style.backgroundImage = _bgCoverOriginal;
    _bgCoverOriginal = null;
  } else {
    // No prior inline style — let the CSS default (or loadBg result) show through
    bgEl.style.backgroundImage = '';
  }
  import('./ui.js').then(({ resampleBgColors }) => resampleBgColors());
}

/**
 * Draw the 200px cover thumbnail onto a large canvas with a heavy gaussian-style
 * blur so it looks like a proper full-bleed background rather than a pixelated tile.
 * Returns a data: URL.
 */
function _upscaleCoverForBg(coverDataUrl) {
  return new Promise(resolve => {
    const img = new Image();
    img.onload = () => {
      // Draw at screen resolution for a crisp base, then blur via CSS handled by
      // the existing --glass-blur variable.  We just need a large enough canvas so
      // the image fills the parallax-bg element without tiling.
      const W = 1600, H = 900;
      const canvas = document.createElement('canvas');
      canvas.width  = W;
      canvas.height = H;
      const ctx = canvas.getContext('2d');

      // Scale to cover, centred
      const scale = Math.max(W / img.naturalWidth, H / img.naturalHeight);
      const sw    = img.naturalWidth  * scale;
      const sh    = img.naturalHeight * scale;
      ctx.drawImage(img, (W - sw) / 2, (H - sh) / 2, sw, sh);

      resolve(canvas.toDataURL('image/jpeg', 0.90));
    };
    img.onerror = () => resolve(coverDataUrl); // fallback: use as-is
    img.src = coverDataUrl;
  });
}

// ═════════════════════════════════════════════════════════════════════════════
// ── "Edit Cover Art" context-menu entry ──────────────────────────────────────
// ═════════════════════════════════════════════════════════════════════════════

$('alb-ctx-edit-cover')?.addEventListener('mousedown', e => {
  e.preventDefault();
  const alb = _ctxAlb;
  _closeAlbumCtxMenu();
  if (alb) _openCoverEditor(alb);
});

// ── Cover Art Editor ──────────────────────────────────────────────────────────

let _coverEditorAlb     = null;
let _coverEditorNewFile = null;
let _coverEditorNewUrl  = null;

function _openCoverEditor(alb) {
  _coverEditorAlb     = alb;
  _coverEditorNewFile = null;
  _coverEditorNewUrl  = null;

  $('cover-editor-title').textContent  = alb.album  || 'Unknown Album';
  $('cover-editor-artist').textContent = alb.artist || 'Unknown Artist';

  const preview = $('cover-editor-preview');
  const ph      = $('cover-editor-placeholder');
  if (alb.cover) {
    preview.src           = alb.cover;
    preview.style.display = 'block';
    ph.style.display      = 'none';
  } else {
    preview.src           = '';
    preview.style.display = 'none';
    ph.style.display      = 'flex';
  }

  $('cover-editor-save').disabled      = true;
  $('cover-editor-status').textContent = '';
  $('cover-editor-status').className   = 'cover-editor-status';

  const backdrop = $('cover-editor-backdrop');
  const modal    = $('cover-editor-modal');
  backdrop.style.display = 'block';
  modal.style.display    = 'block';
  requestAnimationFrame(() => {
    backdrop.classList.add('open');
    modal.classList.add('open');
  });
}

function _closeCoverEditor() {
  const backdrop = $('cover-editor-backdrop');
  const modal    = $('cover-editor-modal');
  backdrop.classList.remove('open');
  modal.classList.remove('open');
  setTimeout(() => {
    backdrop.style.display = 'none';
    modal.style.display    = 'none';
  }, 240);
  _coverEditorAlb     = null;
  _coverEditorNewFile = null;
  _coverEditorNewUrl  = null;
}

function _handleCoverFileSelected(file) {
  if (!file || !file.type.startsWith('image/')) return;
  _coverEditorNewFile = file;
  const reader = new FileReader();
  reader.onload = evt => {
    _coverEditorNewUrl                          = evt.target.result;
    const preview                               = $('cover-editor-preview');
    preview.src                                 = _coverEditorNewUrl;
    preview.style.display                       = 'block';
    $('cover-editor-placeholder').style.display = 'none';
    $('cover-editor-save').disabled             = false;
  };
  reader.readAsDataURL(file);
}

function _resizeCoverDataUrl(dataUrl, size) {
  return new Promise(resolve => {
    const img = new Image();
    img.onload = () => {
      const canvas  = document.createElement('canvas');
      canvas.width  = size;
      canvas.height = size;
      const ctx   = canvas.getContext('2d');
      const scale = Math.max(size / img.naturalWidth, size / img.naturalHeight);
      const w     = img.naturalWidth  * scale;
      const h     = img.naturalHeight * scale;
      ctx.drawImage(img, (size - w) / 2, (size - h) / 2, w, h);
      resolve(canvas.toDataURL('image/jpeg', 0.88));
    };
    img.onerror = () => resolve(dataUrl);
    img.src = dataUrl;
  });
}

$('cover-editor-close')  .addEventListener('click',  _closeCoverEditor);
$('cover-editor-cancel') .addEventListener('click',  _closeCoverEditor);
$('cover-editor-backdrop').addEventListener('click', _closeCoverEditor);
$('cover-editor-modal')  .addEventListener('click',  e => e.stopPropagation());

document.addEventListener('keydown', e => {
  if (e.key === 'Escape' && $('cover-editor-modal').style.display !== 'none') {
    _closeCoverEditor();
  }
});

$('cover-editor-drop-zone').addEventListener('click', e => {
  e.stopPropagation();
  $('cover-editor-file-input').click();
});

$('cover-editor-file-input').addEventListener('change', e => {
  const file = e.target.files[0];
  if (file) _handleCoverFileSelected(file);
  e.target.value = '';
});

$('cover-editor-drop-zone').addEventListener('dragover', e => {
  e.preventDefault();
  $('cover-editor-drop-zone').classList.add('drag-over');
});
$('cover-editor-drop-zone').addEventListener('dragleave', () => {
  $('cover-editor-drop-zone').classList.remove('drag-over');
});
$('cover-editor-drop-zone').addEventListener('drop', e => {
  e.preventDefault();
  $('cover-editor-drop-zone').classList.remove('drag-over');
  const file = e.dataTransfer.files[0];
  if (file) _handleCoverFileSelected(file);
});

$('cover-editor-save').addEventListener('click', async () => {
  if (!_coverEditorAlb || !_coverEditorNewFile || !_coverEditorNewUrl) return;

  const saveBtn  = $('cover-editor-save');
  const statusEl = $('cover-editor-status');
  saveBtn.disabled     = true;
  statusEl.textContent = 'Saving…';
  statusEl.className   = 'cover-editor-status';

  try {
    const mimeType     = _coverEditorNewFile.type || 'image/jpeg';
    const embedDataUrl = await _resizeCoverDataUrl(_coverEditorNewUrl, 600);
    const embedBase64  = embedDataUrl.split(',')[1];
    const thumbDataUrl = await _resizeCoverDataUrl(_coverEditorNewUrl, 200);

    let sidecarUsed = false;
    let sidecarExt  = null;
    let anyWriteErr = false;

    if (window.electronFS?.writeCoverArt) {
      const seen = new Set();
      for (const track of (_coverEditorAlb.tracks || [])) {
        const fp = getFilePath(track.key);
        if (!fp || seen.has(fp)) continue;
        seen.add(fp);
        const result = await window.electronFS.writeCoverArt(fp, embedBase64, mimeType);
        if (!result?.ok) {
          console.warn('[coverEditor] writeCoverArt failed for', fp, result?.error);
          anyWriteErr = true;
        } else if (result.sidecar) {
          sidecarUsed = true;
          sidecarExt  = result.ext || '?';
        }
      }
    }

    const albKey = _coverEditorAlb.key;
    if (albKey && state.library.albums[albKey]) {
      state.library.albums[albKey].cover = thumbDataUrl;
    }
    saveLibraryMeta(state.library.albums, state.library.folders);
    renderBrowser();

    // If cover-bg mode is on and this is the playing album, update bg immediately
    if (_bgCoverEnabled && state.trackKey) {
      const playingAlb = getAlbums().find(a => a.tracks.some(t => t.key === state.trackKey));
      if (playingAlb?.key === albKey) _maybeUpdateBgFromCover(state.trackKey);
    }

    if (anyWriteErr) {
      statusEl.textContent = 'Saved (some files could not be written)';
      statusEl.className   = 'cover-editor-status warn';
    } else if (sidecarUsed) {
      statusEl.textContent = `Saved · cover.jpg written next to files (${sidecarExt} embed not supported)`;
      statusEl.className   = 'cover-editor-status warn';
    } else {
      statusEl.textContent = 'Saved!';
      statusEl.className   = 'cover-editor-status ok';
    }
    setTimeout(_closeCoverEditor, 1100);

  } catch (err) {
    console.error('[coverEditor] save error:', err);
    statusEl.textContent = 'Error: ' + (err.message || String(err));
    statusEl.className   = 'cover-editor-status err';
    saveBtn.disabled     = false;
  }
});