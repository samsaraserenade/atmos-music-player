// No file system in a frame: songs reach node-taglib-sharp as bytes (memory-file.js), never as paths.
const no = () => { throw new Error('no file system here: open songs from their bytes'); };
module.exports = new Proxy({}, { get: () => no });
