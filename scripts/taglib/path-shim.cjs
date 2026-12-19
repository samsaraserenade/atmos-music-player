// The few path helpers node-taglib-sharp uses, for a frame (no Node).
const base = p => String(p).split(/[\\/]/).pop();
const extname = p => { const b = base(p); const i = b.lastIndexOf('.'); return i > 0 ? b.slice(i) : ''; };
const basename = (p, ext) => { const b = base(p); return ext && b.endsWith(ext) ? b.slice(0, -ext.length) : b; };
module.exports = { basename, extname, sep: '/', join: (...a) => a.join('/'), dirname: p => String(p).split('/').slice(0, -1).join('/') || '/' };
