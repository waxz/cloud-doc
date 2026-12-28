// A table's spans come from the shared document, where any editor can write any number. The reader and the Worker's
// first view both build lists from them, so they are held to what a real table needs.

/** The most columns or rows a cell can cover, and the most columns a table is measured over (HTML's own colspan limit). */
export const MAX_SPAN = 1000;

export const cellSpan = (value: unknown) => Math.min(MAX_SPAN, Math.max(1, Math.floor(Number(value)) || 1));

/** Column widths from the first row's cells, as the editor sets them: 0 for a column without one. */
export function spanWidths(cells: { colspan: unknown; colwidth: unknown }[]): number[] {
  const widths: number[] = [];
  for (const { colspan, colwidth } of cells) {
    for (let j = 0, n = cellSpan(colspan); j < n && widths.length < MAX_SPAN; j++) {
      widths.push(Array.isArray(colwidth) ? Number(colwidth[j]) || 0 : 0);
    }
  }
  return widths;
}
