/**
 * Small line icons for diagram boxes and hub cards, drawn for this site on a
 * 24×24 grid (stroke, no fill). The same thing gets the same icon on every
 * page: a server is always `server`, a source always `logs`.
 */
const ICONS: Record<string, string> = {
  team: '<circle cx="9" cy="8" r="3.5"/><path d="M2.5 20c0-3.6 2.9-6 6.5-6s6.5 2.4 6.5 6"/><circle cx="17" cy="9" r="2.5"/><path d="M16 14.2c3 .3 5.5 2.3 5.5 5.8"/>',
  key: '<circle cx="8" cy="15" r="4.5"/><path d="M11.5 12 20 3.5M16.5 7l3 3M14 9.5l2 2"/>',
  server:
    '<rect x="3" y="3.5" width="18" height="7" rx="1.5"/><rect x="3" y="13.5" width="18" height="7" rx="1.5"/><path d="M7 7h.01M7 17h.01"/>',
  service: '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="m8 10 3 2-3 2M13 15h4"/>',
  "hard-drive":
    '<rect x="2.5" y="12" width="19" height="8" rx="2"/><path d="M5 12 8 4.5h8L19 12M6.5 16h.01M10 16h.01"/>',
  database:
    '<ellipse cx="12" cy="5.5" rx="8" ry="3"/><path d="M4 5.5v13c0 1.7 3.6 3 8 3s8-1.3 8-3v-13M4 12c0 1.7 3.6 3 8 3s8-1.3 8-3"/>',
  shield: '<path d="M12 2.5 4 5.5v6c0 5 3.4 8.6 8 10 4.6-1.4 8-5 8-10v-6z"/>',
  network:
    '<rect x="9" y="2.5" width="6" height="5" rx="1"/><rect x="2.5" y="16.5" width="6" height="5" rx="1"/><rect x="15.5" y="16.5" width="6" height="5" rx="1"/><path d="M12 7.5V12M5.5 16.5V12h13v4.5"/>',
  globe:
    '<circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3c2.5 2.6 3.8 5.6 3.8 9S14.5 18.4 12 21c-2.5-2.6-3.8-5.6-3.8-9S9.5 5.6 12 3z"/>',
  "map-pin":
    '<path d="M12 21s-7-6.1-7-11.5a7 7 0 0 1 14 0C19 14.9 12 21 12 21z"/><circle cx="12" cy="9.5" r="2.5"/>',
  link: '<path d="M10 14a4 4 0 0 0 5.7 0l3.5-3.5a4 4 0 0 0-5.7-5.7l-1 1M14 10a4 4 0 0 0-5.7 0l-3.5 3.5a4 4 0 0 0 5.7 5.7l1-1"/>',
  monitor: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>',
  heartbeat: '<path d="M2.5 12h4l2-5 4 10 2.5-5h6.5"/>',
  "status-page":
    '<rect x="3" y="3.5" width="18" height="17" rx="2"/><path d="M3 8.5h18M7 13h.01M7 16.5h.01M10 13h7M10 16.5h5"/>',
  bell: '<path d="M6 16V11a6 6 0 0 1 12 0v5l1.5 2h-15zM10 20.5a2 2 0 0 0 4 0"/>',
  calendar: '<rect x="3" y="5" width="18" height="16" rx="2"/><path d="M3 10h18M8 3v4M16 3v4"/>',
  escalate: '<path d="M4 20h4v-5h4v-5h4V5h4"/>',
  logs: '<path d="M8 6h12M8 12h12M8 18h12M4 6h.01M4 12h.01M4 18h.01"/>',
  collector: '<path d="M4 4h16l-6 8v6l-4 2.5V12z"/>',
  dashboard:
    '<rect x="3" y="3" width="8" height="10" rx="1.5"/><rect x="13" y="3" width="8" height="6" rx="1.5"/><rect x="13" y="11" width="8" height="10" rx="1.5"/><rect x="3" y="15" width="8" height="6" rx="1.5"/>',
  bug: '<rect x="7" y="7" width="10" height="13" rx="5"/><path d="M12 7v13M9 4.5l1.5 2M15 4.5l-1.5 2M3 13h4M17 13h4M4 8l3 2M20 8l-3 2M4 19l3-2M20 19l-3-2"/>',
  release: '<path d="M12 3v12M7 10l5 5 5-5M4 20h16"/>',
  website:
    '<rect x="2.5" y="4" width="19" height="16" rx="2"/><path d="M2.5 8.5h19M6 6.3h.01M8.5 6.3h.01"/>',
  cloud: '<path d="M7 18.5h10.5a4 4 0 0 0 .6-7.95A6 6 0 0 0 6.4 9.6 4.5 4.5 0 0 0 7 18.5z"/>',
  zone: '<rect x="3" y="3" width="18" height="18" rx="2" stroke-dasharray="3 2.5"/>',
  laptop: '<rect x="4.5" y="5" width="15" height="10" rx="1.5"/><path d="M2.5 19h19l-2-4h-15z"/>',
  book: '<path d="M4 4.5A1.5 1.5 0 0 1 5.5 3H20v15H5.5A1.5 1.5 0 0 0 4 19.5zM4 19.5A1.5 1.5 0 0 0 5.5 21H20"/>',
  rocket:
    '<path d="M12 15 9 12c1.5-4.5 4.5-8 10.5-8.5C19 9.5 15.5 12.5 12 15zM9 12 5 11l3-3.5h4M12 15l1 4 3.5-3v-4M6 18c-1.5.5-2.5 2-2.5 2.5 1 0 2.5-1 3-2.5"/>',
  check: '<circle cx="12" cy="12" r="9"/><path d="m8 12 3 3 5-6"/>',
  settings:
    '<circle cx="12" cy="12" r="3"/><path d="M12 2.5v3M12 18.5v3M2.5 12h3M18.5 12h3M5.3 5.3l2.1 2.1M16.6 16.6l2.1 2.1M5.3 18.7l2.1-2.1M16.6 7.4l2.1-2.1"/>',
  eye: '<path d="M2.5 12S6 5 12 5s9.5 7 9.5 7-3.5 7-9.5 7-9.5-7-9.5-7z"/><circle cx="12" cy="12" r="3"/>',
};

export const icon = (name: string): string | undefined => ICONS[name];
export const iconNames = Object.keys(ICONS);
