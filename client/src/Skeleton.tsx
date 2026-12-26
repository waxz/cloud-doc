// What a page looks like while it is on its way: its shape, shimmering, instead of a blank or a spinner. CSS only
// (.page-skeleton in styles.css); it fades in after a moment, so a quick load never shows it.

// the text lines' widths, in %; 0 is the gap between two paragraphs
const LINES = [96, 91, 94, 62, 0, 93, 88, 95, 71, 0, 90, 84];

export function PageSkeleton({ label = 'Opening page…', note }: { label?: string; note?: string }) {
  return (
    <div className="page-skeleton" role="status" aria-label={label}>
      <div className="sk sk-title" />
      <div className="sk sk-meta" />
      {LINES.map((width, i) =>
        width ? <div key={i} className="sk sk-line" style={{ width: `${width}%`, animationDelay: `${i * 70}ms` }} /> : <div key={i} className="sk-gap" />
      )}
      {note && <p className="page-skeleton-note">{note}</p>}
    </div>
  );
}

/** The boot screen's mark: the document icon, writing its lines (the same as in index.html). */
export function BootMark() {
  return (
    <div className="brand-mark boot-mark">
      <svg xmlns="http://www.w3.org/2000/svg" width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d="M14 3v4a1 1 0 0 0 1 1h4" />
        <path d="M17 21h-10a2 2 0 0 1 -2 -2v-14a2 2 0 0 1 2 -2h7l5 5v11a2 2 0 0 1 -2 2" />
        <path className="boot-line" pathLength={1} d="M9 9l1 0" />
        <path className="boot-line" pathLength={1} d="M9 13l6 0" />
        <path className="boot-line" pathLength={1} d="M9 17l6 0" />
      </svg>
    </div>
  );
}
