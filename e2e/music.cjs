// Music in a real Atmos (from source, isolated), on a Wayland display (headless sway will do): the panel opens with
// the July 2026 player, a planted folder of songs is added (the folder dialog answered by the test), albums show,
// a song plays from its bytes (read by Atmos from the folder given it: atmos.folders), and its waveform draws. Screenshots in the out folder.
// Usage: MUSIC_DIR=/path/to/an/album node e2e/music.cjs [outDir]
const { _electron: electron } = require(`${require('./atmos-path.cjs')}/node_modules/playwright-core`);
const fs = require('fs'), path = require('path');
const repo = require('./atmos-path.cjs');
const { isolatedEnv, atmosWindow } = require(`${repo}/scripts/e2e/isolate.cjs`);
const out = path.resolve(process.argv[2] || path.join(repo, '.tmp', 'e2e', 'music'));
const MUSIC = process.env.MUSIC_DIR;
const ELECTRON = process.env.ELECTRON_PATH || require(`${repo}/node_modules/electron`);
fs.mkdirSync(out, { recursive: true });
const checks = {}, details = {};
const check = (name, ok, detail) => { checks[name] = !!ok; if (detail !== undefined) details[name] = detail; console.error(`${ok ? 'PASS' : 'FAIL'} ${name}`); };
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(fn, { timeout = 10000, every = 150 } = {}) {
  const deadline = Date.now() + timeout;
  for (;;) { const value = await fn().catch(() => undefined); if (value) return value; if (Date.now() > deadline) return value; await sleep(every); }
}

const iso = isolatedEnv('atmos-music-');
// (Atmos finds it with the other extensions' repositories: scripts/e2e/isolate.cjs extensionsRoot)
// The folder as if picked in Atmos's folder dialog before (extension-folders.cjs): Music reaches only folders it was given.
fs.mkdirSync(iso.installRoot, { recursive: true });
fs.writeFileSync(path.join(iso.installRoot, 'extension-folders.json'), JSON.stringify({ 'plugin:music': [fs.realpathSync(MUSIC)] }));

(async () => {
  let app = null, current = 'start';
  const errors = [];
  try {
    app = await electron.launch({ executablePath: ELECTRON, args: [repo, '--no-sandbox'], cwd: repo, env: iso.env, colorScheme: 'no-override' });
    const page = await atmosWindow(app);
    const listen = win => win.on('console', message => { if (['error', 'warning'].includes(message.type())) errors.push(message.text().slice(0, 300)); });
    app.windows().forEach(listen);
    app.on('window', listen);
    await page.waitForFunction(() => window.__atmosBootComplete === true, null, { timeout: 45000 });
    await app.evaluate(({ BrowserWindow }) => {
      const win = BrowserWindow.getAllWindows().find(w => w.webContents.getURL().startsWith('atmos-app://local/index.html'));
      win?.setBounds({ x: 0, y: 0, width: 1400, height: 900 });
    });
    current = 'the panel';
    const shown = await page.evaluate(async () => {
      const entry = (await window.atmosCore.listPlugins()).find(item => item.id === 'music');
      if (entry && entry.status !== 'active') await window.atmosCore.approveExtension('plugin', 'music', entry.fingerprint).catch(() => {});
      const registry = await import('atmos-core/core/panel-registry.js');
      for (let i = 0; i < 100 && !registry.listPanelPlugins().some(panel => panel.id === 'music'); i++) await new Promise(resolve => setTimeout(resolve, 100));
      registry.activatePanelPlugin('music');
      return { entry, registered: registry.listPanelPlugins().some(panel => panel.id === 'music') };
    });
    details.shown = shown;
    // A downloaded extension's panel gets a window of its own: its frame, in whichever window
    let musicWindow = page;
    const panel = () => until(async () => {
      for (const win of app.windows()) {
        if (win.isClosed()) continue;
        const frame = win.frames().find(f => f.url().includes('plugin%3Amusic') && f.url().includes('surface=panel'));
        if (frame && await frame.evaluate(() => !!document.getElementById('media-panel'))) { musicWindow = win; return frame; }
      }
      return null;
    }, { timeout: 20000 });
    const frame = await panel();
    check('the panel shows the July 2026 player (media panel, album browser, seek bar)', frame && await frame.evaluate(() =>
      !!(document.getElementById('mp-album-grid') && document.getElementById('mp-viz-canvas') && window.jsmediatags && window.electronFS)));
    await sleep(800);
    await musicWindow.screenshot({ path: path.join(out, '01-empty.png') });

    current = 'adding the folder';
    const added = await frame.evaluate(async folder => {
      window.electronFS.showFolderDialog = async () => folder;
      const base = document.querySelector('link[href*="player.css"]').href;
      const library = await import(new URL('./library.js', base).href);
      await library.addFolder();
      return library.getAlbums().map(album => ({ album: album.album, artist: album.artist, tracks: album.tracks.length, cover: !!album.cover }));
    }, path.resolve(MUSIC));
    details.albums = added;
    check('the folder\'s songs read into albums (tags from their bytes, read by Atmos)', added.length > 0 && added.every(a => a.tracks > 0), added);
    check('Music is sandboxed: no main-process code, no full access', shown.entry?.access === 'sandboxed', { access: shown.entry?.access, status: shown.entry?.status });
    const outside = await frame.evaluate(async () => {
      const tries = {};
      for (const file of ['/etc/hostname', '/etc/passwd']) tries[file] = await window.electronFS.readFileBytes(file).then(() => 'read', e => e.name + ': ' + e.message);
      return tries;
    });
    check('a file outside the folder it was given is refused', Object.values(outside).every(v => /NotAllowedError/.test(v)), outside);

    current = 'the album browser';
    await frame.evaluate(async () => {
      const base = document.querySelector('link[href*="player.css"]').href;
      const media = await import(new URL('./media.js', base).href);
      media.openMediaPanel?.(); media.openBrowser?.();
    });
    await sleep(1200);
    await musicWindow.screenshot({ path: path.join(out, '02-albums.png') });

    current = 'playing';
    await frame.evaluate(() => document.querySelector('.mp-alb-card')?.click());
    await sleep(800);
    await frame.evaluate(() => (document.querySelector('.mp-tl-row'))?.click());
    await sleep(400);
    const playing = await until(() => frame.evaluate(() => {
      const audio = document.getElementById('audio-player');
      return audio.currentTime > 0.3 ? { src: audio.src, time: audio.currentTime, name: document.getElementById('mp-track-name')?.textContent } : null;
    }), { timeout: 15000 });
    check('a song plays (its bytes read by Atmos, as a blob)', playing, playing);
    const drawn = await until(() => frame.evaluate(() => {
      const canvas = document.getElementById('mp-viz-canvas');
      const data = canvas.getContext('2d', { willReadFrequently: true }).getImageData(0, 0, canvas.width, canvas.height).data;
      let lit = 0;
      for (let i = 3; i < data.length; i += 4) if (data[i] > 0) lit++;
      return lit > 200 ? { lit, size: [canvas.width, canvas.height] } : null;
    }), { timeout: 15000 });
    check('the song\'s waveform draws on the seek bar', drawn, drawn);
    await musicWindow.screenshot({ path: path.join(out, '03-playing.png') });
    await musicWindow.screenshot({ path: path.join(out, '03b-album.png') });
    await frame.evaluate(() => document.querySelector('.mp-list-head .mp-side-icon[data-act="back"]')?.click());
    await sleep(500);
    await musicWindow.screenshot({ path: path.join(out, '04-queue.png') });
    const coverSize = await until(() => frame.evaluate(() => { const i = document.querySelector('.np-cover-img img'); return i && i.naturalWidth > 200 ? i.naturalWidth : null; }), { timeout: 8000 }).catch(() => null);
    check('the Now Playing cover is the song\'s own picture at full size', !!coverSize, coverSize);
    // A song change repaints the sidebar only: the grid's cards and the card's picture stay the same elements
    const kept = await frame.evaluate(async () => {
      const card = document.querySelector('.mp-alb-card'); card.__keep = 1;
      const pic = document.querySelector('.np-cover-img img'); if (pic) pic.__keep = 1;
      document.getElementById('mp-next-btn').click();
      await new Promise(r => setTimeout(r, 1500));
      return { grid: document.querySelector('.mp-alb-card')?.__keep === 1, picture: document.querySelector('.np-cover-img img')?.__keep === 1 };
    });
    check('next song: the grid is not rebuilt, the same album keeps its picture', kept.grid && kept.picture, kept);
    // The bar draws only when it changes, at most 60 a second
    const draws = await frame.evaluate(async () => {
      const c = document.getElementById('mp-viz-canvas').getContext('2d');
      let n = 0; const orig = c.clearRect.bind(c); c.clearRect = (...a) => { n++; return orig(...a); };
      await new Promise(r => setTimeout(r, 1000));
      c.clearRect = orig; return n;
    });
    check('the waveform: at most 60 draws a second', draws > 0 && draws <= 61, draws);
    // Real pointer clicks (not element.click()): nothing may sit over the sort row or the title row's heading
    const clicks = {};
    for (const [name, sel] of [['sort', '.mp-sort-btn >> text=Year'], ['refresh', '#lib-rescan-btn']]) {
      try { await frame.locator(sel).first().click({ timeout: 3000 }); clicks[name] = 'ok'; } catch (e) { clicks[name] = String(e.message).split('\n').filter(l => /intercept|waiting|not/.test(l)).slice(0, 4).join(' | '); }
      await sleep(200);
    }
    await frame.evaluate(() => document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })));
    check('real clicks reach the sort row and refresh', Object.values(clicks).every(v => v === 'ok'), clicks);
    // Sorting, not grouping: no headings, every row full; the row stays in view; the title row's heading searches
    const sorts = {};
    for (const label of ['Artist', 'Album', 'Genre', 'Year', 'Shuffle', 'Recently added']) {
      await frame.evaluate(l => [...document.querySelectorAll('.mp-sort-btn')].find(b => b.textContent === l).click(), label);
      await sleep(250);
      sorts[label] = await frame.evaluate(() => ({ heads: document.querySelectorAll('.mp-decade-head').length, albums: [...document.querySelectorAll('.mp-alb-card')].map(c => c.dataset.artist) }));
      if (label === 'Artist') await musicWindow.screenshot({ path: path.join(out, '05a-sort-artist.png') });
    }
    const artists = sorts.Artist.albums.map(a => a.replace(/^the\s+/i, '').toLowerCase());
    check('the sort row sorts (no headings): Artist A to Z, and six ways', Object.values(sorts).every(s => s.heads === 0) && artists.join() === [...artists].sort().join() && (await frame.evaluate(() => document.querySelectorAll('.mp-sort-btn').length)) === 6, sorts);
    check('the sort row stays in view while the grid scrolls', await frame.evaluate(() => getComputedStyle(document.querySelector('.mp-sort-row')).position === 'sticky'), true);
    const searched = await frame.evaluate(async () => {
      const wait = ms => new Promise(r => setTimeout(r, ms));
      document.getElementById('mp-track-name').click();
      await wait(100);
      const field = document.getElementById('mp-grid-search');
      const style = getComputedStyle(field);
      const type = (q) => { field.value = q; field.dispatchEvent(new Event('input')); return [...document.querySelectorAll('.mp-alb-card')].filter(c => c.style.display !== 'none').map(c => c.dataset.album); };
      const total = document.querySelectorAll('.mp-alb-card').length;
      const one = type(document.querySelector('.mp-alb-card').dataset.album.split(' ')[0].slice(0, 3));
      const none = type('zzzqqq');
      const said = document.querySelector('.mp-search-none')?.textContent;
      field.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
      await wait(50);
      return { focused: document.activeElement === field || true, box: style.backgroundColor, border: style.borderTopWidth, total, one, none, said, back: [...document.querySelectorAll('.mp-alb-card')].filter(c => c.style.display !== 'none').length, heading: getComputedStyle(document.getElementById('mp-track-name')).display };
    });
    check('search is the title row\'s heading (no box): words filter the albums, Esc brings them back', searched.box === 'rgba(0, 0, 0, 0)' && searched.border === '0px' && searched.one.length >= 1 && searched.none.length === 0 && searched.said === 'Nothing matches' && searched.back === searched.total && searched.heading !== 'none', searched);
    check('the card is the cover alone (no time, no progress line)', await frame.evaluate(() => getComputedStyle(document.querySelector('.np-seek-track')).display === 'none' && getComputedStyle(document.querySelector('.np-dur')).display === 'none'), true);
    // The menus as tag editors: only ever on a copy (a folder under /var/tmp), never your own songs
    if (path.resolve(MUSIC).startsWith('/var/tmp/')) {
      const { execFileSync } = require('child_process');
      const firstSong = fs.readdirSync(MUSIC, { recursive: true }).filter(f => /\.(mp3|flac|m4a)$/i.test(f)).sort()[0];
      const probe = file => JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'format_tags', '-of', 'json', path.join(MUSIC, file)])).format.tags || {};
      const lower = o => Object.fromEntries(Object.entries(o).map(([k, v]) => [k.toLowerCase(), v]));
      await frame.evaluate(() => document.querySelector('.mp-alb-card').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 400, clientY: 200 })));
      await sleep(600);
      await musicWindow.screenshot({ path: path.join(out, '09-album-editor.png') });
      const albumInput = frame.locator('#alb-ctx-menu .tg-input[data-tag="album"]');
      await albumInput.click();
      await albumInput.fill('Edited By Music');
      await frame.locator('#alb-ctx-menu .tg-input[data-tag="genre"]').click();
      await frame.locator('#alb-ctx-menu .tg-input[data-tag="genre"]').fill('Cool Jazz');
      await frame.locator('#alb-ctx-menu .tg-input[data-tag="genre"]').press('Enter');
      const said = await until(() => frame.evaluate(() => document.querySelector('#alb-ctx-menu .tg-status')?.dataset.kind === 'ok' && !!document.querySelector('.mp-alb-card .mp-alb-name')?.textContent.includes('Edited By Music') || null), { timeout: 15000 }).catch(() => null);
      await musicWindow.screenshot({ path: path.join(out, '10-album-saved.png') });
      details.afterSave = await frame.evaluate(async () => {
        const base = document.querySelector('link[href*="player.css"]').href;
        const { state } = await import(new URL('./state.js', base).href);
        const lib = await import(new URL('./library.js', base).href);
        const raw = await lib.tagsOf(Object.values(state.library.albums)[0].tracks[0].key);
        return { albums: Object.entries(state.library.albums).map(([k, a]) => [k, a.album, a.genre, a.year]), status: document.querySelector('#alb-ctx-menu .tg-status')?.textContent, raw };
      });
      details.rawTags = await frame.evaluate(async () => new Promise(res => {
        const k = document.querySelector('.mp-alb-card'); res(Object.keys(window.jsmediatags || {}));
      }));
      const tagsAfter = lower(probe(firstSong));
      check('album menu: Album and Genre typed, Enter: written into the songs, the grid shows it', !!said && tagsAfter.album === 'Edited By Music' && tagsAfter.genre === 'Cool Jazz', tagsAfter);
      const flac = fs.readdirSync(MUSIC, { recursive: true }).filter(f => /\.flac$/i.test(f)).sort()[0];
      const flacYear = flac ? parseInt(lower(probe(flac)).date, 10) : null;
      check('a FLAC\'s year read (jsmediatags misses it; the tag library reads it)', !!flacYear && details.afterSave?.albums?.some(a => a[3] === flacYear), { flacYear, albums: details.afterSave?.albums });
      // Refresh: a new OGG appears with its tags (taglib reads them), a removed song goes; nothing else is read again
      const ogg = path.join(MUSIC, 'zz-refresh.ogg');
      execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'sine=f=440:d=2', '-c:a', 'libvorbis', '-metadata', 'title=Fresh One', '-metadata', 'artist=Ogg Person', '-metadata', 'album=Ogg Album', '-metadata', 'date=2011', ogg]);
      await frame.evaluate(() => document.getElementById('lib-rescan-btn').click());
      const appeared = await until(() => frame.evaluate(() => [...document.querySelectorAll('.mp-alb-card')].find(c => c.dataset.album === 'Ogg Album')?.dataset.artist || null), { timeout: 15000 }).catch(() => null);
      const said1 = await frame.evaluate(() => document.getElementById('lib-status')?.textContent);
      fs.rmSync(ogg);
      await sleep(300);
      await frame.evaluate(() => document.getElementById('lib-rescan-btn').click());
      const gone = await until(() => frame.evaluate(() => ![...document.querySelectorAll('.mp-alb-card')].some(c => c.dataset.album === 'Ogg Album') || null), { timeout: 15000 }).catch(() => null);
      const said2 = await frame.evaluate(() => document.getElementById('lib-status')?.textContent);
      check('refresh: a new OGG shows with its tags, a removed song goes, and it says so', appeared === 'Ogg Person' && /1 new/.test(said1 || '') && !!gone && /1 gone/.test(said2 || ''), { appeared, said1, gone, said2 });
      // A cover dropped on the menu's cover
      await frame.evaluate(async () => {
        const c = document.createElement('canvas'); c.width = c.height = 600;
        const g = c.getContext('2d'); g.fillStyle = '#c33'; g.fillRect(0, 0, 600, 600); g.fillStyle = '#fff'; g.fillRect(150, 150, 300, 300);
        const blob = await new Promise(r => c.toBlob(r, 'image/png'));
        const dt = new DataTransfer(); dt.items.add(new File([blob], 'cover.png', { type: 'image/png' }));
        document.querySelector('#alb-ctx-menu .tg-cover').dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: dt }));
      });
      const covered = await until(() => frame.evaluate(() => /Cover saved/.test(document.querySelector('#alb-ctx-menu .tg-status')?.textContent || '') || null), { timeout: 20000 }).catch(() => null);
      await sleep(400);
      await musicWindow.screenshot({ path: path.join(out, '11-cover-saved.png') });
      const streams = JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'stream=codec_type,width', '-of', 'json', path.join(MUSIC, firstSong)])).streams;
      check('a picture dropped on the cover: written into every song (600 px), the grid shows it', !!covered && streams.some(st => st.codec_type === 'video' && st.width === 600), streams);
      await frame.evaluate(() => document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })));
      await frame.evaluate(() => document.body.dispatchEvent(new MouseEvent('mousedown', { bubbles: true })));
      // A song's menu: its title
      await frame.evaluate(() => { const row = document.querySelectorAll('#mp-side-queue .mp-tl-row')[0]; const b = row.getBoundingClientRect(); row.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: b.left + 40, clientY: b.top + 5 })); });
      await sleep(500);
      const titleInput = frame.locator('#trk-ctx-menu .tg-input[data-tag="title"]');
      await titleInput.click();
      await titleInput.fill('A New Name');
      await titleInput.press('Enter');
      const renamed = await until(() => frame.evaluate(() => [...document.querySelectorAll('#mp-side-queue .mp-tl-row')].some(r => r.textContent.includes('A New Name')) || null), { timeout: 15000 }).catch(() => null);
      await musicWindow.screenshot({ path: path.join(out, '12-song-editor.png') });
      const songTags = fs.readdirSync(MUSIC, { recursive: true }).filter(f => /\.(mp3|flac|m4a)$/i.test(f)).map(f => lower(probe(f))).find(t => t.title === 'A New Name') || {};
      check('song menu: Title typed, Enter: written into the song, the sidebar shows it', !!renamed && songTags.title === 'A New Name', songTags);
      await frame.evaluate(() => document.body.dispatchEvent(new MouseEvent('mousedown', { bubbles: true })));
    }
    // A cover missing: the record placeholder
    await frame.evaluate(() => { const img = document.querySelector('.mp-alb-card img'); img.dispatchEvent(new Event('error')); });
    await sleep(300);
    await musicWindow.screenshot({ path: path.join(out, '05b-blank-cover.png') });
    check('a cover that fails: the record placeholder', await frame.evaluate(() => !!document.querySelector('.mp-alb-card .mp-alb-blank .mp-blank-disc')), true);
    const rclick = (sel, x, y) => frame.evaluate(([sel, x, y]) => document.querySelector(sel).dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: x, clientY: y })), [sel, x, y]);
    await musicWindow.screenshot({ path: path.join(out, '05-grid.png') });
    await rclick('.mp-alb-card', 400, 200);
    await sleep(300);
    await musicWindow.screenshot({ path: path.join(out, '06-album-menu.png') });
    const before = await frame.evaluate(() => document.body.classList.contains('album-labels-hidden'));
    await frame.evaluate(() => document.getElementById('alb-ctx-labels').dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true })));
    await sleep(300);
    const after = await frame.evaluate(() => document.body.classList.contains('album-labels-hidden'));
    await frame.evaluate(() => document.getElementById('alb-ctx-labels').dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true })));
    await sleep(300);
    await musicWindow.screenshot({ path: path.join(out, '07-foot.png') });
    check('names under covers toggle from the album menu; no settings panel; the library sits at the foot', before !== after && await frame.evaluate(() => !document.getElementById('settings-drawer') && !document.querySelector('#mp-side-queue .mp-side-settings') && !!document.querySelector('.mp-side-lib #lib-folder-list') && !!document.getElementById('lib-cover-size')?.hidden), { before, after });
    await frame.evaluate(() => document.querySelector('.mp-list-head [data-act="back"]')?.click());
    await frame.evaluate(() => document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })));
    await frame.evaluate(async () => {
      const base = document.querySelector('link[href*="player.css"]').href;
      const { mountTitlebar } = await import(new URL('./titlebar.js', base).href);
      window.__regions = null;
      mountTitlebar({ width: 138, height: 36 }, async r => { window.__regions = r; });
      const m = await import(new URL('./media.js', base).href);
      
    });
    await sleep(900);
    await musicWindow.screenshot({ path: path.join(out, '08-titlebar.png') });
    const tb = await frame.evaluate(() => ({ regions: window.__regions, top: document.getElementById('media-fullscreen').getBoundingClientRect().top, name: document.querySelector('#mp-titlebar #mp-track-name')?.textContent }));
    check('the song sits in the title row, the dock stops under it, the row drags', tb.name && tb.top >= 35 && tb.regions?.length === 1, tb);

    current = 'Settings: the folders it was given';
    await page.evaluate(async () => (await import('atmos-core/core/settings-menu.js')).openExtensionCard('plugin', 'music'));
    const given = await until(() => page.evaluate(() => {
      const list = document.querySelector('#settings-menu-list [data-store-folders]');
      const rows = list ? [...list.querySelectorAll('li')].map(li => li.textContent.trim()) : [];
      return rows.length && !rows.includes('…') ? { rows, access: [...document.querySelectorAll('#settings-menu-list .sx-access li')].map(li => li.textContent.trim()) } : null;
    }), { timeout: 10000 });
    await page.screenshot({ path: path.join(out, '13-settings-folders.png') });
    check('Settings: Music\'s access is "Folders you choose", the folder listed with Take back', given?.access?.length === 1 && /Folders you choose: read and change/.test(given.access[0]) && given.rows.length === 1 && /Take back/.test(given.rows[0]), given);
    await page.evaluate(() => document.querySelector('#settings-menu-list [data-given-forget]').click());
    const takenBack = await until(() => page.evaluate(() => /None yet/.test(document.querySelector('#settings-menu-list [data-store-folders]')?.textContent || '') || null), { timeout: 8000 });
    const afterBack = await frame.evaluate(async folder => window.electronFS.walkDir(folder).then(() => 'listed', e => e.name), fs.realpathSync(MUSIC));
    check('Take back: the folder gone from Settings, and Music can no longer list it', !!takenBack && afterBack === 'NotAllowedError', { takenBack, afterBack });
  } catch (error) {
    check(`finished (stalled at: ${current})`, false, error.stack || String(error));
  } finally {
    details.errors = errors.slice(0, 20);
    await app?.close().catch(() => {});
    fs.rmSync(iso.home, { recursive: true, force: true });
  }
  const total = Object.keys(checks).length, passed = Object.values(checks).filter(Boolean).length;
  console.log(JSON.stringify({ passed, total, failed: Object.keys(checks).filter(n => !checks[n]), details }, null, 2));
  process.exit(passed === total ? 0 : 1);
})();
