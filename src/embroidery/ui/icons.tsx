// Small stroke icons (no arrow glyphs in labels; icons carry direction where needed).
import type { ReactNode } from "react";

function I({ children, size = 22 }: { children: ReactNode; size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      {children}
    </svg>
  );
}

export const Icon = {
  move: () => (
    <I>
      <path d="M8 13V5.5a1.5 1.5 0 0 1 3 0V12M11 11.5V4.5a1.5 1.5 0 0 1 3 0V12M14 11.5V6a1.5 1.5 0 0 1 3 0v7.5a6.5 6.5 0 0 1-6.5 6.5h-.6a6 6 0 0 1-4.6-2.2L3.6 15a1.6 1.6 0 0 1 2.4-2.1L8 15" />
    </I>
  ),
  rect: () => (
    <I>
      <rect x="4" y="5" width="16" height="14" rx="1" strokeDasharray="3 2.5" />
    </I>
  ),
  ellipse: () => (
    <I>
      <ellipse cx="12" cy="12" rx="8.5" ry="6.5" strokeDasharray="3 2.5" />
    </I>
  ),
  lasso: () => (
    <I>
      <path d="M7 16c-2.4-1-4-2.9-4-5 0-3.9 4-7 9-7s9 3.1 9 7-4 7-9 7c-1 0-2-.1-2.9-.4" />
      <circle cx="7.5" cy="17.5" r="2" />
      <path d="M7 19.5c0 1.5 1 2.5 2.5 2.5" />
    </I>
  ),
  polygon: () => (
    <I>
      <path d="M5 7l7-3 7 5-2 10H7z" strokeDasharray="3 2.5" />
      <circle cx="5" cy="7" r="1.4" fill="currentColor" />
      <circle cx="12" cy="4" r="1.4" fill="currentColor" />
      <circle cx="19" cy="9" r="1.4" fill="currentColor" />
    </I>
  ),
  color: () => (
    <I>
      <path d="M4 20l9.5-9.5M15 4v3M19.5 8.5h-3M18 5l-2 2M11 6l1.5 1.5" />
      <path d="M12 10l2 2" />
    </I>
  ),
  crop: () => (
    <I>
      <path d="M6 2v14a2 2 0 0 0 2 2h14M2 6h14a2 2 0 0 1 2 2v14" />
    </I>
  ),
  undo: () => (
    <I>
      <path d="M9 14L4 9l5-5" />
      <path d="M4 9h10.5a5.5 5.5 0 0 1 0 11H11" />
    </I>
  ),
  redo: () => (
    <I>
      <path d="M15 14l5-5-5-5" />
      <path d="M20 9H9.5a5.5 5.5 0 0 0 0 11H13" />
    </I>
  ),
  plus: () => (
    <I>
      <path d="M12 5v14M5 12h14" />
    </I>
  ),
  minus: () => (
    <I>
      <path d="M5 12h14" />
    </I>
  ),
  fit: () => (
    <I>
      <path d="M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5" />
    </I>
  ),
  play: () => (
    <I>
      <path d="M7 4.5v15l12-7.5z" fill="currentColor" />
    </I>
  ),
  pause: () => (
    <I>
      <path d="M7 4.5h3.5v15H7zM13.5 4.5H17v15h-3.5z" fill="currentColor" />
    </I>
  ),
  trash: () => (
    <I>
      <path d="M4 7h16M10 11v6M14 11v6M6 7l1 13h10l1-13M9 7V4h6v3" />
    </I>
  ),
  keep: () => (
    <I>
      <rect x="3" y="3" width="18" height="18" rx="2" strokeDasharray="2.5 2.5" />
      <rect x="8" y="8" width="8" height="8" rx="1" fill="currentColor" stroke="none" />
    </I>
  ),
  invert: () => (
    <I>
      <circle cx="12" cy="12" r="8.5" />
      <path d="M12 3.5a8.5 8.5 0 0 1 0 17z" fill="currentColor" />
    </I>
  ),
  rotateLeft: () => (
    <I>
      <path d="M4 4v5h5" />
      <path d="M4.5 9A8 8 0 1 1 6 16.5" />
    </I>
  ),
  rotateRight: () => (
    <I>
      <path d="M20 4v5h-5" />
      <path d="M19.5 9A8 8 0 1 0 18 16.5" />
    </I>
  ),
  mirror: () => (
    <I>
      <path d="M12 3v18M9 6L3 18h6zM15 6l6 12h-6z" />
    </I>
  ),
  center: () => (
    <I>
      <circle cx="12" cy="12" r="3" />
      <path d="M12 2v5M12 17v5M2 12h5M17 12h5" />
    </I>
  ),
  wand: () => (
    <I>
      <path d="M4 20L15 9M15 3v2M19 7h2M18 4l-1.5 1.5M12 5.5L13 7M17 11l1.5 1" />
    </I>
  ),
  close: () => (
    <I>
      <path d="M6 6l12 12M18 6L6 18" />
    </I>
  ),
  check: () => (
    <I size={18}>
      <path d="M5 12.5l4.5 4.5L19 7" />
    </I>
  ),
};
