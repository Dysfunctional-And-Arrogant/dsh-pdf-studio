import React from 'react';

const P = (d) => ['path', { d }];
const R = (x, y, width, height, rx = 0) => ['rect', { x, y, width, height, rx }];
const C = (cx, cy, r) => ['circle', { cx, cy, r }];

const ICONS = {
  cursor: [P('m4 4 7.07 17 2.51-7.39L21 11.07Z')],
  selectText: [
    P('M4 8V4h4M16 4h4v4M20 16v4h-4M8 20H4v-4'),
    P('M8 8h8M8 12h8M8 16h5'),
  ],
  underline: [P('M6 4v6a6 6 0 0 0 12 0V4'), P('M4 20h16')],
  wave: [P('M3 15c3-3 6 3 9 0s6 3 9 0'), P('M3 8c3-3 6 3 9 0s6 3 9 0')],
  strike: [
    P('M4 12h16'),
    P('M16 6c-.7-1.5-2.3-2.5-4.5-2.5C8 3.5 6 5 6 7.4c0 2 1.3 3.1 3.5 3.8'),
    P('M8 18c.7 1.5 2.3 2.5 4.5 2.5 3.5 0 5.5-1.5 5.5-3.9 0-1.5-.8-2.5-2.2-3.3'),
  ],
  languages: [
    P('m5 8 6 6M4 14l6-6 2-3M2 5h12M7 2h1'),
    P('m22 22-5-10-5 10M14 18h6'),
  ],
  message: [P('M21 15a2 2 0 0 1-2 2H8l-5 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2Z')],
  text: [P('M4 7V4h16v3M9 20h6M12 4v16')],
  pen: [P('M12 20h9M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z')],
  highlighter: [
    P('m9 11-6 6v3h9l3-3'),
    P('m22 12-4.6 4.6a2 2 0 0 1-2.8 0l-5.2-5.2a2 2 0 0 1 0-2.8L14 4Z'),
  ],
  square: [R(4, 4, 16, 16, 2)],
  ellipse: [C(12, 12, 8)],
  undo: [P('M9 14 4 9l5-5'), P('M4 9h10.5a5.5 5.5 0 0 1 5.5 5.5 5.5 5.5 0 0 1-5.5 5.5H11')],
  redo: [P('m15 14 5-5-5-5'), P('M20 9H9.5a5.5 5.5 0 0 0 0 11H13')],
  plus: [P('M12 5v14M5 12h14')],
  minus: [P('M5 12h14')],
  chevronLeft: [P('m15 18-6-6 6-6')],
  chevronRight: [P('m9 18 6-6-6-6')],
  chevronUp: [P('m18 15-6-6-6 6')],
  chevronDown: [P('m6 9 6 6 6-6')],
  rotateCcw: [P('M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8'), P('M3 3v5h5')],
  rotateCw: [P('M21 12a9 9 0 1 1-9-9c2.52 0 4.93 1 6.74 2.74L21 8'), P('M21 3v5h-5')],
  arrowUp: [P('m5 12 7-7 7 7M12 19V5')],
  arrowDown: [P('M12 5v14m7-7-7 7-7-7')],
  copy: [
    R(8, 8, 14, 14, 2),
    P('M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2'),
  ],
  trash: [
    P('M3 6h18M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6M8 6V4a1 1 0 0 1 1-1h6a1 1 0 0 1 1 1v2M10 11v6M14 11v6'),
  ],
  panelLeft: [R(3, 3, 18, 18, 2), P('M9 3v18')],
  panelRight: [R(3, 3, 18, 18, 2), P('M15 3v18')],
  folderOpen: [
    P('m6 14 1.5-2.9A2 2 0 0 1 9.24 10H20a2 2 0 0 1 1.94 2.5l-1.54 6a2 2 0 0 1-1.95 1.5H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h3.9a2 2 0 0 1 1.69.9l.81 1.2a2 2 0 0 0 1.67.9H18a2 2 0 0 1 2 2v2'),
  ],
  save: [
    P('M15.2 3a2 2 0 0 1 1.4.6l3.8 3.8A2 2 0 0 1 21 8.8V19a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h10.2z'),
    P('M17 21v-8H7v8M7 3v5h8'),
  ],
  download: [P('M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4M7 10l5 5 5-5M12 15V3')],
  x: [P('M18 6 6 18M6 6l12 12')],
  check: [P('M20 6 9 17l-5-5')],
  file: [
    P('M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z'),
    P('M14 2v4a2 2 0 0 0 2 2h4'),
  ],
  shield: [
    P('M20 13c0 5-3.5 7.5-7.7 9a1 1 0 0 1-.6 0C7.5 20.5 4 18 4 13V6a1 1 0 0 1 1-1c2 0 4.5-1.2 6.2-2.7a1 1 0 0 1 1.6 0C14.5 3.8 17 5 19 5a1 1 0 0 1 1 1Z'),
    P('m9 12 2 2 4-4'),
  ],
  page: [P('M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8Z'), P('M14 2v6h6')],
  zoomIn: [C(11, 11, 7), P('m21 21-4.3-4.3M8 11h6M11 8v6')],
  zoomOut: [C(11, 11, 7), P('m21 21-4.3-4.3M8 11h6')],
  fit: [P('M8 3H5a2 2 0 0 0-2 2v3M21 8V5a2 2 0 0 0-2-2h-3M3 16v3a2 2 0 0 0 2 2h3M16 21h3a2 2 0 0 0 2-2v-3')],
  info: [C(12, 12, 10), P('M12 16v-4M12 8h.01')],
  more: [C(5, 12, 1), C(12, 12, 1), C(19, 12, 1)],
  home: [P('m3 10 9-7 9 7v10a1 1 0 0 1-1 1h-5v-7H9v7H4a1 1 0 0 1-1-1Z')],
  image: [R(3, 3, 18, 18, 2), C(8.5, 8.5, 1.5), P('m21 15-5-5L5 21')],
  stack: [P('m12 2 9 5-9 5-9-5Z'), P('m3 12 9 5 9-5M3 17l9 5 9-5')],
  alert: [P('M10.3 3.9 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0Z'), P('M12 9v4M12 17h.01')],
  hardDrive: [P('M22 12H2M5.45 5.11 2 12v6a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-6l-3.45-6.89A2 2 0 0 0 16.76 4H7.24a2 2 0 0 0-1.79 1.11ZM6 16h.01M10 16h.01')],
  monitor: [R(2, 3, 20, 14, 2), P('M8 21h8M12 17v4')],
  folder: [P('M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 8 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z')],
  refresh: [P('M3 12a9 9 0 0 1 15.5-6.3L21 8M21 3v5h-5M21 12a9 9 0 0 1-15.5 6.3L3 16M3 21v-5h5')],
};

export function Icon({ name, size = 16, strokeWidth = 1.8, className, ...rest }) {
  const shapes = ICONS[name] || ICONS.file;
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
      className={className}
      {...rest}
    >
      {shapes.map(([tag, attrs], index) => React.createElement(tag, { key: index, ...attrs }))}
    </svg>
  );
}

export default Icon;
