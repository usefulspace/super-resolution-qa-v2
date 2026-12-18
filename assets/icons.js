const paths = {
  map: '<path d="m3 5 6-2 6 2 6-2v16l-6 2-6-2-6 2Zm6-2v16m6-14v16"/>',
  archive: '<path d="M3 8h18v12H3zM2 4h20v4H2zm7 8h6"/>',
  help: '<circle cx="12" cy="12" r="9"/><path d="M9.5 9a2.6 2.6 0 1 1 4.3 2c-1.3.9-1.8 1.2-1.8 2.4m0 3.2v.1"/>',
  demo: '<path d="M9 3h6m-5 0v6l-6.2 9.4A1.7 1.7 0 0 0 5.3 21h13.4a1.7 1.7 0 0 0 1.5-2.6L14 9V3M7 14h10"/>',
  pin: '<path d="M20 10c0 5-8 12-8 12S4 15 4 10a8 8 0 0 1 16 0Z"/><circle cx="12" cy="10" r="2.6"/>',
  down: '<path d="m6 9 6 6 6-6"/>',
  hand: '<path d="M8 12V5a1.6 1.6 0 0 1 3.2 0v6-7a1.6 1.6 0 0 1 3.2 0v7-5.4a1.6 1.6 0 0 1 3.2 0v6.7V8.5a1.6 1.6 0 0 1 3.2 0V15c0 4.5-2.8 7-7 7-3 0-4.6-.9-6.4-3L3 12.6c-1.4-2.4 1.2-3.7 2.7-2.1L8 13Z"/>',
  draw: '<path d="M7 4h10M4 7v10m16-10v10M7 20h10M2 2h4v4H2zM18 2h4v4h-4zM2 18h4v4H2zM18 18h4v4h-4z"/>',
  reset: '<path d="M4 5v6h6M4 11a8.4 8.4 0 1 1 2.4 7.3"/>',
  plus: '<path d="M5 12h14M12 5v14"/>',
  minus: '<path d="M5 12h14"/>',
  fit: '<path d="M3 9V4h5m8 0h5v5m0 6v5h-5m-8 0H3v-5"/><circle cx="12" cy="12" r="3"/>',
  layers: '<path d="m12 3 10 5-10 5L2 8Zm-10 9 10 5 10-5M2 16l10 5 10-5"/>',
  focus:
    '<circle cx="12" cy="12" r="7.5"/><circle cx="12" cy="12" r="2.5"/><path d="M12 2v4m0 12v4M2 12h4m12 0h4"/>',
  time: '<circle cx="12" cy="12" r="9"/><path d="M12 7v6l3 2"/>',
  x: '<path d="M5 5l14 14M5 19 19 5"/>',
  check: '<path d="m4 12 5 5L20 6"/>',
  file: '<path d="M5 2h9l5 5v15H5Zm9 0v6h5M8 13h8m-8 4h5"/>',
  info: '<circle cx="12" cy="12" r="9"/><path d="M12 11v5m0-9v.4"/>',
  history: '<path d="M3 4v5h5M3 9a9 9 0 1 1 1 8m8-10v6l4 2"/>',
  download: '<path d="M4 16v4h16v-4M12 3v12m-5-5 5 5 5-5"/>',
  link: '<path d="m9 15 6-6M8 11l-2.8 2.8c-4.6 4.6.4 9.6 5 5L13 16m-2-8 2.8-2.8c4.6-4.6 9.6.4 5 5L16 13"/>',
  search: '<circle cx="10" cy="10" r="6.8"/><path d="m15 15 6 6"/>',
  lock: '<rect x="5" y="10" width="14" height="11" rx="2"/><path d="M8 10V7a4 4 0 0 1 8 0v3m-4 5v2"/>',
  eye: '<path d="M2 12c6-10 14-10 20 0-6 10-14 10-20 0Z"/><circle cx="12" cy="12" r="2.6"/>',
  stack: '<path d="M3 4h13v13H3ZM8 8h13v13H8Z"/>',
  grid: '<path d="M3 3h7v7H3Zm11 0h7v7h-7ZM3 14h7v7H3Zm11 0h7v7h-7Z"/>',
  orbit: '<circle cx="12" cy="12" r="7"/><ellipse cx="12" cy="12" rx="12" ry="3.5" transform="rotate(-40 12 12)"/>',
  scan: '<path d="M4 8V4h4m8 0h4v4M4 16v4h4m8 0h4v-4M2 12h20M9 8h6m-6 8h6"/>',
};
export const ico = (name, size = 20) =>
  '<svg aria-hidden="true" width="' +
  size +
  '" height="' +
  size +
  '" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">' +
  (paths[name] || '') +
  '</svg>';
