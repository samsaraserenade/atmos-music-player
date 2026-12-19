/**
 * Songs for node-taglib-sharp from their bytes, in a frame (no file system):
 * a growable stream in memory, read and written in place; `bytes()` is the
 * file as written. A partial file (its head and tail, `size` its whole
 * length) reads where it has bytes and throws elsewhere: enough for a
 * song's length and tags without reading all of it.
 */
import { File, SeekOrigin } from './taglib.js';

class MemoryStream {
  constructor(parts, size, canWrite) {
    this.parts = parts;          // [{ at, bytes }]
    this._length = size;
    this.canWrite = canWrite;
    this.position = 0;
  }
  get length() { return this._length; }
  close() {}
  seek(offset, origin) {
    this.position = origin === SeekOrigin.Begin ? offset : origin === SeekOrigin.Current ? this.position + offset : this._length + offset;
  }
  _whole() {
    const only = this.parts[0];
    if (this.parts.length !== 1 || only.at !== 0 || only.bytes.length < this._length) throw new Error('only part of this file was read');
    return only;
  }
  read(buffer, offset, length) {
    const want = Math.max(0, Math.min(length, this._length - this.position));
    if (!want) return 0;
    const part = this.parts.find(p => this.position >= p.at && this.position + want <= p.at + p.bytes.length);
    if (!part) throw new Error('that part of the file wasn’t read');
    buffer.set(part.bytes.subarray(this.position - part.at, this.position - part.at + want), offset);
    this.position += want;
    return want;
  }
  setLength(length) {
    const whole = this._whole();
    if (length > whole.bytes.length) { const grown = new Uint8Array(Math.max(length, whole.bytes.length * 1.5 | 0)); grown.set(whole.bytes); whole.bytes = grown; }
    this._length = length;
    if (this.position > length) this.position = length;
  }
  write(buffer, bufferOffset, length) {
    const data = (buffer.toByteArray ? buffer.toByteArray() : buffer).subarray(bufferOffset, bufferOffset + length);
    const end = this.position + data.length;
    if (end > this._length) this.setLength(end);
    this._whole().bytes.set(data, this.position);
    this.position = end;
    return data.length;
  }
  bytes() { return this._whole().bytes.slice(0, this._length); }
}

/** A song from its bytes: { file, bytes() } (bytes() = it as written since). `name` gives its type by extension. */
export function openSong(name, bytes) {
  const stream = new MemoryStream([{ at: 0, bytes: new Uint8Array(bytes) }], bytes.byteLength ?? bytes.length, true);
  const file = File.createFromAbstraction({ name, readStream: stream, writeStream: stream, closeStream() {} });
  return { file, bytes: () => stream.bytes() };
}

/** A song read from its head and tail only (`size` its whole length), to read; throws if it needs more. */
export function peekSong(name, size, head, tail) {
  const parts = [{ at: 0, bytes: new Uint8Array(head) }];
  if (tail?.byteLength) parts.push({ at: size - tail.byteLength, bytes: new Uint8Array(tail) });
  const stream = new MemoryStream(parts, size, false);
  return File.createFromAbstraction({ name, readStream: stream, writeStream: stream, closeStream() {} });
}

export { File };
export { Picture, PictureType, ByteVector } from './taglib.js';
