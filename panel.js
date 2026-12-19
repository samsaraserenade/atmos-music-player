/**
 * Music: the player Atmos started as (July 2026, before 1.0), on its own.
 * Its page (player/player.html, player.css) is put in place, its file
 * access answered by Atmos from the folders you choose (player/fs-bridge.js),
 * then it starts (player/app.js).
 */
import atmos from 'atmos-sdk';
import { bridgeAudio } from './player/fs-bridge.js';

const here = path => new URL(path, import.meta.url).href;

document.head.append(Object.assign(document.createElement('link'), { rel: 'stylesheet', href: here('./player/player.css') }));
const markup = await fetch(here('./player/player.html')).then(response => response.text());
document.body.insertAdjacentHTML('beforeend', markup);
bridgeAudio(document.getElementById('audio-player'));

// jsmediatags (reads songs' tags) is a plain script that sets window.jsmediatags
await new Promise((resolve, reject) => {
  const script = Object.assign(document.createElement('script'), { src: here('./player/jsmediatags.min.js') });
  script.onload = resolve;
  script.onerror = reject;
  document.head.append(script);
});

await import('./player/app.js');

// Music's own window, whose title row is the panel's (Atmos 2.0.9+): the
// playing song goes in that row, where Atmos would have written "Music".
// Atmos's glass under the page (the panel declares "glass"): the bars take the
// bar material, the rest the panel's.
// The waveform bar sits on the window's own glass, as the rest does (7 Dec); only the title row differs
try { atmos.surface?.trackGlass?.(); } catch {}

const controls = atmos.surface?.windowControls;
if (controls) {
  const { mountTitlebar } = await import('./player/titlebar.js');
  mountTitlebar(controls, regions => atmos.surface.setDragRegions(regions));
}
