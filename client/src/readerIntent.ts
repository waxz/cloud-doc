// What the reader was doing when the editor was asked for, repeated once the editor is on screen.
export interface TextPoint {
  /** The block, and how many characters into its text. */
  id: string;
  offset: number;
}

export type Intent =
  | { type: 'click'; selector: string }
  | { type: 'select'; start: TextPoint; end: TextPoint }
  | { type: 'event'; event: Event };

/** Where a point falls in the editor's text. Where two pieces of text meet (two cells of a table), a selection's start
 * belongs at the beginning of the next and its end at the end of the one before. */
function textPosition({ id, offset }: TextPoint, start: boolean): [Node, number] | null {
  const content = document.querySelector(`.page-opening .bn-editor[contenteditable] [data-id="${CSS.escape(id)}"] .bn-block-content`);
  if (!content) return null;
  const walker = document.createTreeWalker(content, NodeFilter.SHOW_TEXT);
  let left = offset;
  let node: Node | null;
  let last: [Node, number] | null = null;
  while ((node = walker.nextNode())) {
    const length = node.textContent?.length ?? 0;
    if (start ? left < length : left <= length) return [node, left];
    left -= length;
    last = [node, length];
  }
  return start && left === 0 ? last : null;
}

/** Tries for a few seconds: the editor's controls appear a moment after its text. */
export function replay(intent: Intent, attempt = 0): void {
  const again = () => {
    if (attempt < 20) window.setTimeout(() => replay(intent, attempt + 1), 250);
  };
  if (intent.type === 'event') {
    window.dispatchEvent(intent.event);
  } else if (intent.type === 'click') {
    const target = document.querySelector<HTMLElement>(`.page-opening :is(${intent.selector})`);
    if (target) target.click();
    else again();
  } else {
    const start = textPosition(intent.start, true);
    const end = textPosition(intent.end, false);
    if (!start || !end) return again();
    const range = document.createRange();
    range.setStart(...start);
    range.setEnd(...end);
    // Twice: once now, and once more for a selection toolbar that wasn't listening yet.
    const select = () => {
      window.getSelection()?.removeAllRanges();
      window.getSelection()?.addRange(range);
    };
    select();
    window.setTimeout(select, 400);
  }
}
