import { state } from './state.js';
import { save }  from './persist.js';

function applyCoverSize(px) {
  document.documentElement.style.setProperty('--alb-cover-size', px + 'px');
  const val = document.getElementById('lib-cover-size-val');
  if (val) val.textContent = px + 'px';
}

function applyBrowserOpacity(pct) {
  document.documentElement.style.setProperty('--browser-opacity', (pct / 100).toFixed(2));
  const val = document.getElementById('lib-browser-opacity-val');
  if (val) val.textContent = pct + '%';
}

function applySeekbarOpacity(pct) {
  document.documentElement.style.setProperty('--seekbar-opacity', (pct / 100).toFixed(2));
  const val = document.getElementById('lib-seekbar-opacity-val');
  if (val) val.textContent = pct + '%';
}

// Sync on startup after state is loaded
(fn => (document.readyState === 'complete' ? fn() : window.addEventListener('load', fn)))(() => {
  const sz = state.albumCoverSize ?? 160;
  const sl = document.getElementById('lib-cover-size');
  if (sl) sl.value = sz;
  applyCoverSize(sz);

  const bop = state.browserOpacity ?? 69;
  const bsl = document.getElementById('lib-browser-opacity');
  if (bsl) bsl.value = bop;
  applyBrowserOpacity(bop);

  const sop = state.seekbarOpacity ?? 80;
  const ssl = document.getElementById('lib-seekbar-opacity');
  if (ssl) ssl.value = sop;
  applySeekbarOpacity(sop);

  // Atmosphere sliders — values already applied via ui.js applyXxx() calls in app.js,
  // but we still need to sync the DOM slider thumb positions here.
  const _s = (id, val) => { const el = document.getElementById(id); if (el) el.value = val; };
  _s('px-strength',    state.parallaxStrength ?? 0);
  _s('atm-glass-blur', state.glassBlur        ?? 0);
  _s('atm-glass-sat',  state.glassSaturation  ?? 100);
  _s('atm-vignette',   state.vignette         ?? 0);
  _s('atm-brightness', state.bgBrightness     ?? 100);
});

const _stop = e => e.stopPropagation();

// Album labels toggle
const _labelsToggle = document.getElementById('album-labels-toggle');
if (_labelsToggle) {
  // Restore from localStorage
  const _labelsHidden = localStorage.getItem('atmos_album_labels_hidden') === '1';
  document.body.classList.toggle('album-labels-hidden', _labelsHidden);
  _labelsToggle.checked = !_labelsHidden;
  _labelsToggle.addEventListener('change', e => {
    const hide = !e.target.checked;
    document.body.classList.toggle('album-labels-hidden', hide);
    localStorage.setItem('atmos_album_labels_hidden', hide ? '1' : '0');
  });
  _labelsToggle.closest('.vis-row, .sd-row')?.addEventListener('click', e => e.stopPropagation());
}

;(function() {
  const slider = document.getElementById('album-dim-slider');
  const valEl  = document.getElementById('album-dim-val');

  // Apply dim mode — default is 'always' (was previously 'hover')
  const dimMode = localStorage.getItem('atmos_album_dim_mode2') || 'always';
  document.body.classList.toggle('albums-always-dimmed', dimMode === 'always');
  localStorage.setItem('atmos_album_dim_mode2', dimMode);

  function applyDimSlider(val) {
    const t = val / 100;
    document.documentElement.style.setProperty('--alb-dim-opacity', (1 - 0.70 * t).toFixed(3));
    document.documentElement.style.setProperty('--alb-dim-bright',  (1 - 0.40 * t).toFixed(3));
    document.documentElement.style.setProperty('--alb-dim-sat',     (1 - 0.30 * t).toFixed(3));
    document.body.classList.remove('albums-no-hover');
    if (valEl) valEl.textContent = val === 0 ? 'Off' : val + '%';
    localStorage.setItem('atmos_album_dim', val);
  }

  const savedVal = 0;  // no dimming (7 Dec): the option is gone
  if (slider) slider.value = savedVal;
  applyDimSlider(savedVal);

  slider?.addEventListener('input', e => { e.stopPropagation(); applyDimSlider(parseInt(e.target.value, 10)); });
  slider?.addEventListener('click', e => e.stopPropagation());
  slider?.closest('.lib-slider-row')?.addEventListener('click', e => e.stopPropagation());
}());

const coverSl = document.getElementById('lib-cover-size');
coverSl.addEventListener('input', e => {
  _stop(e);
  const px = parseInt(e.target.value);
  state.albumCoverSize = px;
  applyCoverSize(px);
  save();
});
coverSl.addEventListener('click', _stop);

const browserSl = document.getElementById('lib-browser-opacity');
browserSl.addEventListener('input', e => {
  _stop(e);
  const pct = parseInt(e.target.value);
  state.browserOpacity = pct;
  applyBrowserOpacity(pct);
  save();
});
browserSl.addEventListener('click', _stop);

const seekbarSl = document.getElementById('lib-seekbar-opacity');
seekbarSl.addEventListener('input', e => {
  _stop(e);
  const pct = parseInt(e.target.value);
  state.seekbarOpacity = pct;
  applySeekbarOpacity(pct);
  save();
});
seekbarSl.addEventListener('click', _stop);

// ── Settings drawer — single panel with accordion sections ───────────────
(function() {
  const drawer = document.getElementById('settings-drawer');

  function closeSettings() {
    drawer.classList.remove('open');
    document.body.classList.remove('drawer-open');
  }

  function openSettings() {
    fillSliders();
    drawer.classList.add('open');
    document.body.classList.add('drawer-open');
  }

  function toggleSettings() {
    drawer.classList.contains('open') ? closeSettings() : openSettings();
  }

  document.getElementById('settings-scrim')?.addEventListener('click', e => { e.stopPropagation(); closeSettings(); });
  document.addEventListener('keydown', e => {
    if (e.key === 'Escape' && drawer.classList.contains('open')) { e.stopPropagation(); closeSettings(); }
  }, true);

  // ✕ close button
  document.getElementById('settings-drawer-close')?.addEventListener('click', e => {
    e.stopPropagation();
    closeSettings();
  });

  // Context menu "Settings" item
  document.getElementById('acc-settings')?.addEventListener('click', e => {
    e.stopImmediatePropagation();
    e.stopPropagation();
    toggleSettings();
  }, true);

  // "Set Background" — no close
  document.getElementById('bg-item-drawer')?.addEventListener('click', e => {
    e.stopPropagation();
    document.getElementById('bg-upload')?.click();
  });

  // Sliders show their filled part through --pct
  function fillSlider(el) {
    const min = +el.min || 0, max = +el.max || 100;
    el.style.setProperty('--pct', ((el.value - min) / (max - min) * 100) + '%');
  }
  function fillSliders() { drawer.querySelectorAll('input[type=range]').forEach(fillSlider); }
  drawer.addEventListener('input', e => { if (e.target.type === 'range') fillSlider(e.target); }, true);
  fillSliders();

  // Prevent scroll leaking
  document.getElementById('settings-panel-main')?.addEventListener('wheel', e => e.stopPropagation(), { passive: true });

  window._openSettings  = openSettings;
  window._closeSettings = closeSettings;

}());
