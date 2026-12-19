/**
 * What the player (written for its own Electron window, July 2026) called
 * `window.electronFS`, answered by Atmos itself since 0.17.0: the folders
 * you choose for Music (atmos.folders, "folders": "write"), nothing else on
 * the computer. Music has no main-process code any more and runs sandboxed
 * (7 Dec 2026: it had full access only to read your music).
 *
 * Its files are "music-file:" addresses: an <audio> or fetch() given one
 * gets the file's bytes, read through Atmos, as a blob URL (a frame can't
 * open files). Tags and covers are read and written here, in the frame, with
 * node-taglib-sharp working on the songs' bytes (taglib/memory-file.js).
 */
import atmos from 'atmos-sdk';

const SCHEME = 'music-file:';
const pathOf = url => decodeURIComponent(url.slice(SCHEME.length));
const AUDIO = ['mp3', 'm4a', 'aac', 'flac', 'ogg', 'oga', 'opus', 'wav', 'webm', 'weba'];
const HEAD = 512 * 1024;   // a song's length and tags are in its head (and, for some, its tail)
const TAIL = 256 * 1024;
const MAX_PICTURE = 20 * 1024 * 1024;

// The last few files read: their bytes and a blob URL of them (the song playing and its waveform share one).
const read = new Map();
function fileFor(url) {
  if (!read.has(url)) {
    read.set(url, atmos.folders.read(pathOf(url)).then(bytes => { const blob = new Blob([bytes]); return { blob, url: URL.createObjectURL(blob) }; }));
    while (read.size > 3) {
      const [oldest, made] = read.entries().next().value;
      read.delete(oldest);
      made.then(file => URL.revokeObjectURL(file.url), () => {});
    }
  }
  return read.get(url);
}
/** A file written: its cached bytes let go, so it plays as written. */
const forgetRead = file => {
  const url = SCHEME + encodeURIComponent(file);
  const made = read.get(url);
  if (!made) return;
  read.delete(url);
  made.then(one => URL.revokeObjectURL(one.url), () => {});
};

// node-taglib-sharp (a megabyte), loaded the first time a song's tags or length are asked for.
let _tags = null;
const tagLib = () => (_tags ??= import('./taglib/memory-file.js'));

/** Each of `items` through `work`, four at a time, in order. */
async function each(items, work) {
  const out = new Array(items.length);
  let next = 0;
  const run = async () => { while (next < items.length) { const i = next++; out[i] = await work(items[i]); } };
  await Promise.all([run(), run(), run(), run()]);
  return out;
}

/** A song opened from its head and tail only (its length and tags); the whole file if those aren't enough. */
async function peek(file) {
  const { peekSong, openSong } = await tagLib();
  const head = await atmos.folders.readWithSize(file, { length: HEAD });
  const name = file.split('/').pop();
  if (head.size <= HEAD) return openSong(name, head.bytes).file;
  try {
    const tail = await atmos.folders.read(file, { offset: -TAIL });
    return peekSong(name, head.size, head.bytes, tail);
  } catch {
    return openSong(name, await atmos.folders.read(file)).file;
  }
}

/**
 * Each song changed by `change(file, lib)` in memory, read back as a song,
 * then written whole by Atmos (beside it, then put in its place): never left
 * half written. { written, failed: [{ path, error }] }.
 */
// One write at a time: each reads its songs, changes them and writes them back, so two at once (Album typed, then
// Genre) would each start from the song before the other and the later one undo the earlier.
let writing = Promise.resolve();
function writeEach(files, change) {
  const run = writing.then(() => writeNow(files, change));
  writing = run.catch(() => {});
  return run;
}
async function writeNow(files, change) {
  if (!Array.isArray(files) || !files.length || files.length > 500) throw new Error('Between 1 and 500 songs at once.');
  const lib = await tagLib();
  let written = 0;
  const failed = [];
  for (const target of files) {
    try {
      const song = lib.openSong(target.split('/').pop(), await atmos.folders.read(target));
      try { change(song.file, lib); song.file.save(); } finally { song.file.dispose(); }
      const bytes = song.bytes();
      lib.openSong(target.split('/').pop(), bytes).file.dispose();  // it still reads as a song
      await atmos.folders.write(target, bytes);
      forgetRead(target);
      written++;
    } catch (error) {
      failed.push({ path: String(target), error: error?.message || String(error) });
    }
  }
  return { written, failed };
}

const TEXT = ['title', 'artist', 'album', 'albumArtist', 'genre'];
/** Only known fields, as text of a sane length; year and track as whole numbers, or 0 to clear. */
function cleanTags(raw) {
  const out = {};
  if (!raw || typeof raw !== 'object') return out;
  for (const key of TEXT) if (typeof raw[key] === 'string') out[key] = raw[key].trim().slice(0, 500);
  for (const key of ['year', 'track']) if (raw[key] !== undefined) {
    const n = Number(raw[key]);
    out[key] = Number.isInteger(n) && n >= 0 && n < 10000 ? n : 0;
  }
  return out;
}
function applyTags(file, tags) {
  const tag = file.tag;
  if ('title' in tags) tag.title = tags.title || undefined;
  if ('artist' in tags) tag.performers = tags.artist ? [tags.artist] : [];
  if ('album' in tags) tag.album = tags.album || undefined;
  if ('albumArtist' in tags) tag.albumArtists = tags.albumArtist ? [tags.albumArtist] : [];
  if ('genre' in tags) tag.genres = tags.genre ? [tags.genre] : [];
  if ('year' in tags) tag.year = tags.year;
  if ('track' in tags) tag.track = tags.track;
}

window.electronFS = {
  // A folder you choose (Atmos's folder dialog): its path, or null. Atmos keeps it given until it's forgotten.
  showFolderDialog: async () => (await atmos.folders.pick())?.path ?? null,
  forgetFolder: folder => atmos.folders.forget(folder),
  /** The folders Atmos has given Music (the library drops any it no longer has). */
  givenFolders: async () => (await atmos.folders.list()).map(folder => folder.path),
  // Every song under a folder: { path, size, modified } (a song whose size or time changed is read again)
  walkDir: folder => atmos.folders.walk(folder, { extensions: AUDIO }),
  // A file's size and time: { size, modified }
  statFile: file => atmos.folders.stat(file),
  readFileBytes: (file, most) => (Number.isFinite(most) && most > 0 ? atmos.folders.read(file, { length: most }) : atmos.folders.read(file)),
  toFileUrl: file => SCHEME + encodeURIComponent(file),
  showItemInFolder: file => atmos.folders.reveal(file),
  // The editor (tags.js): tags and a front cover written into songs; a picture chosen to be one
  writeTags: (files, tags) => { const clean = cleanTags(tags); return writeEach(files, file => applyTags(file, clean)); },
  writeCover(files, bytes, mime) {
    const data = new Uint8Array(bytes || []);
    if (!data.length || data.length > MAX_PICTURE) return Promise.reject(new Error('The picture is empty or over 20 MB.'));
    const type = /^image\/(jpeg|png|webp)$/.test(String(mime || '')) ? String(mime) : 'image/jpeg';
    return writeEach(files, (file, { Picture, PictureType, ByteVector }) => {
      const picture = Picture.fromFullData(ByteVector.fromByteArray(data), PictureType.FrontCover, type, '');
      file.tag.pictures = [picture, ...(file.tag.pictures || []).filter(p => p.type !== PictureType.FrontCover)];
    });
  },
  // A picture from the open dialog (anywhere you choose it): { bytes, mime }, or null.
  async chooseImage() {
    const chosen = await atmos.files.open({ types: ['image/jpeg', 'image/png', 'image/webp'] });
    if (!chosen) return null;
    if (chosen.bytes.length > MAX_PICTURE) throw new Error('That picture is over 20 MB.');
    return { bytes: chosen.bytes, mime: /^image\/(png|webp)$/.test(chosen.type) ? chosen.type : 'image/jpeg' };
  },
  // Songs' lengths in seconds (from their headers; nothing decoded), null where unreadable
  async durations(files) {
    if (!Array.isArray(files) || files.length > 500) throw new Error('At most 500 songs at once.');
    return each(files, async file => {
      try {
        const song = await peek(file);
        try { const ms = song.properties?.durationMilliseconds; return ms > 0 ? Math.round(ms / 1000) : null; } finally { song.dispose(); }
      } catch { return null; }
    });
  },
  // Every tag a song has, read by taglib (OGG, Opus, WAV and WebM, which jsmediatags can't read): the shape
  // library.js reads, picture as { data, format }, or null where unreadable
  async tags(files) {
    if (!Array.isArray(files) || files.length > 500) throw new Error('At most 500 songs at once.');
    const fields = song => {
      try {
        const t = song.tag, pic = (t.pictures || [])[0];
        return {
          title: t.title || '', artist: t.firstPerformer || '', album: t.album || '', albumArtist: t.firstAlbumArtist || '',
          track: t.track || 0, year: t.year || null, genre: t.firstGenre || '',
          picture: pic?.data ? { data: pic.data.toByteArray(), format: pic.mimeType || 'image/jpeg' } : null,
        };
      } finally { song.dispose(); }
    };
    return each(files, async file => {
      try { return fields(await peek(file)); } catch {}
      // A big picture runs past the head: the whole song
      try { return fields((await tagLib()).openSong(file.split('/').pop(), await atmos.folders.read(file)).file); } catch { return null; }
    });
  },
  // What jsmediatags misses (a FLAC's date): each song's year and genre from its tags, or nulls
  async facts(files) {
    if (!Array.isArray(files) || files.length > 500) throw new Error('At most 500 songs at once.');
    return each(files, async file => {
      try {
        const song = await peek(file);
        try { return { year: song.tag.year || null, genre: song.tag.firstGenre || null }; } finally { song.dispose(); }
      } catch { return { year: null, genre: null }; }
    });
  },
};

// fetch() of a music-file: address (the waveform's decode): its bytes, as a response (the frame may not fetch blob: URLs)
const plainFetch = window.fetch.bind(window);
window.fetch = (input, init) => (typeof input === 'string' && input.startsWith(SCHEME)
  ? fileFor(input).then(file => new Response(file.blob))
  : plainFetch(input, init));

/** The player's <audio>: a music-file: source loads as a blob first; play() waits for it. */
export function bridgeAudio(audio) {
  const src = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, 'src');
  const play = audio.play.bind(audio);
  let wanted = '', loading = null;
  Object.defineProperty(audio, 'src', {
    configurable: true,
    get: () => (wanted.startsWith(SCHEME) ? wanted : src.get.call(audio)),
    set(value) {
      wanted = String(value || '');
      if (!wanted.startsWith(SCHEME)) { loading = null; src.set.call(audio, wanted); return; }
      const mine = wanted;
      loading = fileFor(mine).then(file => { if (wanted === mine) src.set.call(audio, file.url); });
    },
  });
  audio.play = () => (loading ? loading.then(play) : play());
}
