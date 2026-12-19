// Puts every option inside the sidebar (7 Dec: "the settings and folder section
// could be better integrated into the sidebar"):
//   its foot: the library's folders, "Add folder", "Settings"
//   "Settings" (or right-clicking the background, the waveform or the grid): every
//   option, in the sidebar's middle, like an album's songs, with a back arrow
// The controls themselves are the ones player.html already has (their handlers are
// attached by id), moved out of the old drawer.

import { setSidePlaces } from './media.js';
import { addFolder, onRefreshing } from './library.js';

const $ = id => document.getElementById(id);
const sections = [...document.querySelectorAll('#settings-panel-main .sd-section')];
const byHeading = name => sections.find(s => s.querySelector('.sd-heading')?.textContent === name);

// Sliders show their filled part through --pct
function fillSlider(el) {
  const min = +el.min || 0, max = +el.max || 100;
  el.style.setProperty('--pct', ((el.value - min) / (max - min) * 100) + '%');
}
document.addEventListener('input', e => { if (e.target.type === 'range') fillSlider(e.target); }, true);

const ICON_PLUS = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"><path d="M12 5v14M5 12h14"/></svg>';
const _UNUSED_GEAR = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.7 1.7 0 00.3 1.8l.1.1a2 2 0 11-2.8 2.8l-.1-.1a1.7 1.7 0 00-1.8-.3 1.7 1.7 0 00-1 1.5V21a2 2 0 01-4 0v-.1a1.7 1.7 0 00-1.1-1.5 1.7 1.7 0 00-1.8.3l-.1.1a2 2 0 11-2.8-2.8l.1-.1a1.7 1.7 0 00.3-1.8 1.7 1.7 0 00-1.5-1H3a2 2 0 010-4h.1a1.7 1.7 0 001.5-1.1 1.7 1.7 0 00-.3-1.8l-.1-.1a2 2 0 112.8-2.8l.1.1a1.7 1.7 0 001.8.3H9a1.7 1.7 0 001-1.5V3a2 2 0 014 0v.1a1.7 1.7 0 001 1.5 1.7 1.7 0 001.8-.3l.1-.1a2 2 0 112.8 2.8l-.1.1a1.7 1.7 0 00-.3 1.8V9a1.7 1.7 0 001.5 1H21a2 2 0 010 4h-.1a1.7 1.7 0 00-1.5 1z"/></svg>';

// ── The settings, one element for the sidebar's middle ─────────────────────
const libSection = byHeading('Library');
const settings = document.createElement('div');
settings.className = 'mp-side-settings';
document.body.appendChild(settings);  // in the page from the start; media.js keeps it there, hidden
// No background of Music's own (7 Dec): Atmos's glass. Its section and the panel tint go.
// (kept in the page, hidden: the code that restores them finds them by id)
const gone = document.createElement('div');
gone.hidden = true;
document.body.appendChild(gone);
for (const el of [byHeading('Background'), $('lib-browser-opacity')?.closest('.sd-slider-row'), $('album-dim-slider')?.closest('.sd-slider-row'), document.querySelector('#sc-mode-seg [data-mode="auto"]')]) if (el) gone.appendChild(el);
gone.appendChild(byHeading('Waveform'));  // always white: no options
gone.appendChild(byHeading('Albums'));  // its one switch (names under covers) is on the album menu now
// Sliders take their saved values after this runs: fill them whenever the settings show
new MutationObserver(() => { if (settings.isConnected) settings.querySelectorAll('input[type=range]').forEach(fillSlider); })
  .observe($('mp-side-queue') || document.body, { childList: true });

// ── The sidebar's foot: your folders, with rescan and + at the right ─────────
const foot = document.createElement('div');
foot.className = 'mp-side-lib';
const list = document.createElement('div');
list.className = 'mp-side-lib-folders';
const acts = document.createElement('div');
acts.className = 'mp-side-lib-acts';
foot.append(list, acts);
for (const id of ['lib-folder-list', 'lib-empty-hint']) { const el = $(id); if (el) list.append(el); }
{ const status = $('lib-status'); if (status) list.append(status.closest('.lib-status-row') || status); }
{ const progress = $('lib-progress-bar'); if (progress) list.append(progress); }
const ICON_RESCAN = '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12a9 9 0 11-2.6-6.4L21 8"/><path d="M21 3v5h-5"/></svg>';
const rescan = $('lib-rescan-btn');
if (rescan) { rescan.className = 'mp-side-icon'; rescan.title = 'Look for new and changed songs (Shift: read every song again)'; rescan.innerHTML = ICON_RESCAN; acts.append(rescan); }
onRefreshing(on => rescan?.classList.toggle('turning', on));
const add = document.createElement('button');
add.className = 'mp-side-icon';
add.title = 'Add a music folder';
add.innerHTML = ICON_PLUS;
// addFolder itself, not the old drawer's Add folder button: the drawer is removed below, and clicking its button did nothing
// (7 Dec, the user: "the + folder button in the music app doesn't work").
add.addEventListener('click', e => { e.stopPropagation(); void addFolder(); });
acts.append(add);
{ const hint = $('lib-empty-hint'); if (hint) hint.textContent = 'Add a music folder'; }

// The old drawer, its scrim and menu are no longer used
$('settings-drawer')?.remove();
$('settings-scrim')?.remove();
$('ctx-menu')?.remove();

setSidePlaces({ settings, foot });

// Right-click: no browser menu anywhere (the albums and songs have their own)
document.addEventListener('contextmenu', e => e.preventDefault());

// ── The grid's heading ──────────────────────────────────────────────────────
const bar = document.createElement('div');
bar.id = 'mp-grid-bar';
bar.innerHTML = `<span class="mp-grid-title">Albums</span><span class="mp-grid-count"></span><span class="mp-grid-spacer"></span>`;
$('mp-left')?.classList.add('mp-left-gone');

// Cover size: Ctrl + scroll over the grid (the slider stays, hidden, as its store)
const coverSlider = $('lib-cover-size');
if (coverSlider) { coverSlider.closest('.sd-slider-row')?.remove(); coverSlider.hidden = true; document.body.appendChild(coverSlider); }
$('mp-album-grid')?.addEventListener('wheel', e => {
  if (!e.ctrlKey || !coverSlider) return;
  e.preventDefault();
  e.stopPropagation();
  const step = (+coverSlider.step || 4) * 2;
  const next = Math.min(+coverSlider.max, Math.max(+coverSlider.min, +coverSlider.value + (e.deltaY < 0 ? step : -step)));
  if (next === +coverSlider.value) return;
  coverSlider.value = next;
  coverSlider.dispatchEvent(new Event('input', { bubbles: true }));
}, { passive: false });

const grid = $('mp-album-grid');
function placeBar() {
  if (!grid) return;
  bar.remove();  // the decades head the grid now (media.js _byDecade)
  return;
  const n = grid.querySelectorAll('.mp-alb-card').length;
  bar.querySelector('.mp-grid-count').textContent = n ? String(n) : '';
}
if (grid) {
  new MutationObserver(placeBar).observe(grid, { childList: true });
  placeBar();
}

// ── The sidebar's width: drag its right edge (remembered) ─────────────────────
{
  const KEY = 'music_side_width';
  const MIN = 200, MAX = 520;
  const root = document.documentElement;
  const setW = w => root.style.setProperty('--side-w', `${Math.round(Math.min(MAX, Math.max(MIN, w)))}px`);
  const saved = Number(localStorage.getItem(KEY));
  if (saved) setW(saved);
  const browser = $('mp-browser');
  if (browser) {
    const handle = document.createElement('div');
    handle.id = 'mp-side-handle';
    handle.title = 'Drag to resize';
    browser.appendChild(handle);
    let drag = null;
    handle.addEventListener('pointerdown', e => {
      if (e.button !== 0) return;
      e.preventDefault(); e.stopPropagation();
      drag = { x: e.clientX, w: $('mp-side-queue')?.offsetWidth || 246 };
      handle.setPointerCapture(e.pointerId);
      document.body.classList.add('side-resizing');
    });
    handle.addEventListener('pointermove', e => { if (drag) setW(drag.w + e.clientX - drag.x); });
    const end = () => {
      if (!drag) return;
      drag = null;
      document.body.classList.remove('side-resizing');
      localStorage.setItem(KEY, String($('mp-side-queue')?.offsetWidth || 246));
    };
    handle.addEventListener('pointerup', end);
    handle.addEventListener('pointercancel', end);
    handle.addEventListener('dblclick', () => { root.style.removeProperty('--side-w'); localStorage.removeItem(KEY); });
    handle.addEventListener('click', e => e.stopPropagation());
  }
}
