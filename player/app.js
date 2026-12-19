/**
 * The player's start (its app.js in July 2026, music only): restore what
 * was saved, then sync the page to it.
 */
import { state } from './state.js';
import { load, loadBg, loadTracks, loadLibraryMeta } from './persist.js';
import { setVolume, syncTrack, updateShuffleBtn, updateRepeatBtn, restorePlaylist, initWaveformCache } from './media.js';
import { setParallaxStrength, applySeekStyle, applySeekColor, resampleBgColors,
         applyGlassBlur, applyGlassSaturation, applyVignette, applyBgBrightness } from './ui.js';
import { reconnectFolders, renderLibraryMenu, mergeCompilations } from './library.js';
import './drawer.js';
import './places.js';

// ── 1. Restore persisted state ────────────────────────────────────────────────
load();
loadBg();
initWaveformCache();
loadTracks().then(files => restorePlaylist(files, state.trackIdx, state.trackPos));

loadLibraryMeta().then(({ albums, folders }) => {
  if (albums) {
    // Collapse compilations split in earlier sessions, without a full rescan
    mergeCompilations(albums);
    state.library.albums = albums;
  }
  if (folders) state.library.folders = folders;
  renderLibraryMenu();
  reconnectFolders().then(() => {
    // The last session's library song, its album as the playlist, at its place
    if (state.trackKey) import('./media.js').then(m => m.restoreLibraryTrack(state.trackKey, state.trackPos));
    import('./media.js').then(m => m.reapplyCoverBg?.());
    import('./library.js').then(m => m.fillYears());
  });
});

// ── 2. Sync the page to it ────────────────────────────────────────────────────
setVolume(state.vol);
setParallaxStrength(state.parallaxStrength ?? 0);
updateShuffleBtn();
updateRepeatBtn();
applyGlassBlur(state.glassBlur ?? 0);
applyGlassSaturation(state.glassSaturation ?? 100);
applyVignette(state.vignette ?? 0);
applyBgBrightness(state.bgBrightness ?? 100);

const slider = (id, value) => { const el = document.getElementById(id); if (el) el.value = value; };
slider('px-strength', state.parallaxStrength ?? 0);
slider('atm-glass-blur', state.glassBlur ?? 0);
slider('atm-glass-sat', state.glassSaturation ?? 100);
slider('atm-vignette', state.vignette ?? 0);
slider('atm-brightness', state.bgBrightness ?? 100);

applySeekStyle('waveform');
applySeekColor();
syncTrack();

// The background's colours for the seek bar's "auto" colour, once it has painted
setTimeout(resampleBgColors, 800);

// Space: play or pause (not while typing)
document.addEventListener('keydown', e => {
  if (e.code !== 'Space') return;
  const tag = document.activeElement?.tagName;
  if (tag === 'INPUT' || tag === 'TEXTAREA') return;
  e.preventDefault();
  import('./media.js').then(m => m.togglePlay());
});
