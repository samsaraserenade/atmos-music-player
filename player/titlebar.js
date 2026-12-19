// Music's own window: its title row is ours. The cover and the playing song sit
// where Atmos would write "Music"; Atmos's window buttons stand over the right
// end; the rest of the row drags the window.

const $ = id => document.getElementById(id);

export function mountTitlebar(controls, setDragRegions) {
  const top = Math.max(28, Math.round(controls.height) || 36);
  window.__mpTop = top;
  const root = document.documentElement;
  root.dataset.ownTitlebar = '';
  root.style.setProperty('--mp-top', `${top}px`);
  root.style.setProperty('--mp-controls-w', `${Math.round(controls.width) || 138}px`);

  const bar = document.createElement('header');
  bar.id = 'mp-titlebar';
  bar.dataset.atmosGlass = 'shell';
  const art = $('mp-album-art-wrap');
  const meta = $('mp-track-meta');
  if (art) bar.append(art);
  if (meta) bar.append(meta);
  document.body.append(bar);
  $('mp-left')?.remove();

  // Where the row is empty: from the song's end to the window buttons
  const report = () => {
    const rect = bar.getBoundingClientRect();
    const used = meta ? Math.ceil(meta.getBoundingClientRect().right) + 8 : 0;
    const end = Math.floor(rect.width - (Math.round(controls.width) || 138));
    const regions = [];
    if (end - used > 4) regions.push({ x: used, y: 0, width: end - used, height: top });
    void setDragRegions(regions).catch(() => {});
  };
  new ResizeObserver(report).observe(bar);
  if (meta) {
    new ResizeObserver(report).observe(meta);
    new MutationObserver(report).observe(meta, { childList: true, subtree: true, characterData: true, attributes: true });
  }
  report();

  // The dock may have settled at the very top before this row existed
  import('./media.js').then(m => {
    const [, BAR] = m.getMediaSnapRange();
    if (m.getMediaPhysPos() < top && m.getMediaPhysPos() < BAR) m.setMediaPhysDirect(top);
  });
}
