export type IconName =
  | 'shield'
  | 'bolt'
  | 'sliders'
  | 'list'
  | 'cloud'
  | 'cpu'
  | 'chart'
  | 'eye'
  | 'eyeOff'
  | 'check'
  | 'alert'
  | 'clock'
  | 'ban'
  | 'info'
  | 'refresh'
  | 'close'
  | 'searchSpark'
  | 'external'
  | 'download'
  | 'upload'
  | 'plus'
  | 'minus'
  | 'chevronRight'
  | 'search'
  | 'spark'
  | 'flag';

const ICON_PATHS: Record<IconName, string> = {
  shield:
    '<path d="M12 2.75l7.25 3.1v5.6c0 4.85-3.1 8.85-7.25 10.1-4.15-1.25-7.25-5.25-7.25-10.1v-5.6L12 2.75z"/><path d="M9.4 12.2l1.85 1.85 3.6-3.95"/>',
  bolt: '<path d="M13 2.75L5.5 13.25h5.75L10.5 21.25 18.5 10.75h-5.75L13 2.75z"/>',
  sliders:
    '<line x1="6" y1="4" x2="6" y2="20"/><line x1="12" y1="4" x2="12" y2="20"/><line x1="18" y1="4" x2="18" y2="20"/><circle cx="6" cy="9" r="2.1" fill="currentColor"/><circle cx="12" cy="15" r="2.1" fill="currentColor"/><circle cx="18" cy="10" r="2.1" fill="currentColor"/>',
  list:
    '<circle cx="5.2" cy="6.5" r="1.15" fill="currentColor" stroke="none"/><line x1="9.2" y1="6.5" x2="19.5" y2="6.5"/><circle cx="5.2" cy="12" r="1.15" fill="currentColor" stroke="none"/><line x1="9.2" y1="12" x2="19.5" y2="12"/><circle cx="5.2" cy="17.5" r="1.15" fill="currentColor" stroke="none"/><line x1="9.2" y1="17.5" x2="19.5" y2="17.5"/>',
  cloud:
    '<path d="M7.5 18.25h9.25a3.75 3.75 0 0 0 .5-7.46A5.25 5.25 0 0 0 7.1 8.9 4.25 4.25 0 0 0 7.5 18.25z"/>',
  cpu:
    '<rect x="6.5" y="6.5" width="11" height="11" rx="2.2"/><rect x="10" y="10" width="4" height="4" rx="0.8"/><path d="M9.5 3.5v3M14.5 3.5v3M9.5 17.5v3M14.5 17.5v3M3.5 9.5h3M3.5 14.5h3M17.5 9.5h3M17.5 14.5h3"/>',
  chart:
    '<path d="M4.5 19.25h15"/><rect x="6.25" y="12.25" width="2.75" height="4.5" rx="0.8"/><rect x="10.65" y="8.25" width="2.75" height="8.5" rx="0.8"/><rect x="15" y="5" width="2.75" height="11.75" rx="0.8"/>',
  eye:
    '<path d="M2.5 12s3.5-6.25 9.5-6.25S21.5 12 21.5 12s-3.5 6.25-9.5 6.25S2.5 12 2.5 12z"/><circle cx="12" cy="12" r="2.75"/>',
  eyeOff:
    '<path d="M3 3l18 18"/><path d="M10.58 10.58A2.75 2.75 0 0 0 13.42 13.42"/><path d="M9.36 5.95A9.6 9.6 0 0 1 12 5.75c6 0 9.5 6.25 9.5 6.25a16.8 16.8 0 0 1-3.32 4.18"/><path d="M6.61 7.61A16.5 16.5 0 0 0 2.5 12s3.5 6.25 9.5 6.25a9.4 9.4 0 0 0 4.39-1.06"/>',
  check: '<polyline points="4.75 12.5 9.5 17.25 19.25 7.25"/>',
  alert:
    '<path d="M10.45 4.25L3.1 17.2a1.75 1.75 0 0 0 1.52 2.6h14.76a1.75 1.75 0 0 0 1.52-2.6L13.55 4.25a1.75 1.75 0 0 0-3.1 0z"/><line x1="12" y1="9.5" x2="12" y2="13.5"/><circle cx="12" cy="16.5" r="0.9" fill="currentColor" stroke="none"/>',
  clock: '<circle cx="12" cy="12" r="8.25"/><polyline points="12 7.5 12 12.25 15.25 14"/>',
  ban: '<circle cx="12" cy="12" r="8.25"/><line x1="6.2" y1="6.2" x2="17.8" y2="17.8"/>',
  info:
    '<circle cx="12" cy="12" r="8.25"/><line x1="12" y1="11.25" x2="12" y2="16"/><circle cx="12" cy="8.25" r="0.9" fill="currentColor" stroke="none"/>',
  refresh:
    '<path d="M20 5.5v4.75h-4.75"/><path d="M4 18.5v-4.75h4.75"/><path d="M18.6 9.6A7.5 7.5 0 0 0 5.8 7.5L4 9.25"/><path d="M5.4 14.4a7.5 7.5 0 0 0 12.8 2.1l1.8-1.75"/>',
  close: '<line x1="6.5" y1="6.5" x2="17.5" y2="17.5"/><line x1="17.5" y1="6.5" x2="6.5" y2="17.5"/>',
  searchSpark:
    '<circle cx="10.5" cy="10.5" r="6.25"/><line x1="15.2" y1="15.2" x2="20" y2="20"/><path d="M18.5 4.25l.7 1.75 1.75.7-1.75.7-.7 1.75-.7-1.75-1.75-.7 1.75-.7z" fill="currentColor" stroke="none"/>',
  external:
    '<path d="M14 4.75h5.25V10"/><line x1="19" y1="5" x2="10.5" y2="13.5"/><path d="M18 13.75v4a1.5 1.5 0 0 1-1.5 1.5h-10a1.5 1.5 0 0 1-1.5-1.5v-10A1.5 1.5 0 0 1 6.5 6.25h4"/>',
  download:
    '<path d="M12 4.5v10.25"/><polyline points="7.75 11.25 12 15.5 16.25 11.25"/><path d="M4.75 18.5h14.5"/>',
  upload:
    '<path d="M12 15.5V5.25"/><polyline points="7.75 8.75 12 4.5 16.25 8.75"/><path d="M4.75 18.5h14.5"/>',
  plus: '<line x1="12" y1="5.5" x2="12" y2="18.5"/><line x1="5.5" y1="12" x2="18.5" y2="12"/>',
  minus: '<line x1="5.5" y1="12" x2="18.5" y2="12"/>',
  chevronRight: '<polyline points="9.25 6.5 14.75 12 9.25 17.5"/>',
  search: '<circle cx="11" cy="11" r="6.5"/><line x1="15.8" y1="15.8" x2="20" y2="20"/>',
  spark:
    '<path d="M12 3.25l1.9 4.85 4.85 1.9-4.85 1.9L12 16.75l-1.9-4.85-4.85-1.9 4.85-1.9L12 3.25z"/><path d="M18.25 15.5l.75 1.75 1.75.75-1.75.75-.75 1.75-.75-1.75-1.75-.75 1.75-.75.75-1.75z"/>',
  flag:
    '<path d="M5.5 20V4.75"/><path d="M5.5 5.25h10.25l-1.85 3.6 1.85 3.6H5.5"/>',
};

/**
 * Returns crisp monochrome SVG markup sized to `size` px.
 */
export function getIconSvg(name: IconName, size = 16): string {
  const paths = ICON_PATHS[name];
  return `<svg viewBox="0 0 24 24" width="${size}" height="${size}" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${paths}</svg>`;
}

/**
 * Creates a non-shrinking `<span class="xshield-icon-wrap">` containing a monochrome SVG icon.
 */
export function createIconElement(name: IconName, size = 15): HTMLSpanElement {
  const wrap = document.createElement('span');
  wrap.className = 'xshield-icon-wrap';
  wrap.style.display = 'inline-flex';
  wrap.style.alignItems = 'center';
  wrap.style.justifyContent = 'center';
  wrap.style.flexShrink = '0';
  wrap.style.lineHeight = '1';
  wrap.innerHTML = getIconSvg(name, size);
  return wrap;
}
