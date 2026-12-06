import * as Y from 'yjs';

/**
 * Ids in an imported workspace are derived from the new workspace's id and the old id, so every step of
 * an import (which runs as its own request, with no memory of the others) computes the same new id.
 */
export async function deriveId(workspaceId: string, oldId: string): Promise<string> {
  const d = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`${workspaceId}:${oldId}`)));
  d[6] = (d[6]! & 0x0f) | 0x40;
  d[8] = (d[8]! & 0x3f) | 0x80;
  const h = [...d.subarray(0, 16)].map((x) => x.toString(16).padStart(2, '0')).join('');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20, 32)}`;
}

export interface RewriteLinks {
  pageMap?: Map<string, string>;
  oldWid?: string;
  newWid?: string;
}

export const FILE_URL_G = /\/api\/files\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\//g;
const PAGE_URL_G = /\/w\/([^/?#\s"'<>]+)\/p\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/g;

/** Replaces every file id inside `/api/files/<id>/` links in `text` using `map` (ids not in the map are left alone). */
export function mapFileUrls(text: string, map: Map<string, string>, links?: RewriteLinks): string {
  let next = text.replace(FILE_URL_G, (whole, id: string) => (map.has(id) ? `/api/files/${map.get(id)}/` : whole));
  if (links && (links.pageMap?.size || (links.oldWid && links.newWid && links.oldWid !== links.newWid))) {
    next = next.replace(PAGE_URL_G, (whole, wid: string, pid: string) => {
      if (links.oldWid && wid !== links.oldWid) return whole;
      const mappedPid = links.pageMap?.get(pid);
      if (mappedPid) return `/w/${links.newWid ?? wid}/p/${mappedPid}`;
      if (!links.pageMap && links.oldWid && links.newWid && wid === links.oldWid) {
        return `/w/${links.newWid}/p/${pid}`;
      }
      return whole;
    });
  }
  return next;
}

/** Every file id a piece of text links to (bounded to prevent excessive matches on huge strings). */
export function fileIdsInText(text: string): string[] {
  const seen = new Set<string>();
  const slice = text.length > 500_000 ? text.slice(0, 500_000) : text;
  for (const m of slice.matchAll(FILE_URL_G)) {
    seen.add(m[1]!);
    if (seen.size >= 1000) break;
  }
  return [...seen];
}

function rewriteAttrValue(val: unknown, fileMap: Map<string, string>, links?: RewriteLinks): { next: unknown; changed: boolean } {
  if (typeof val === 'string') {
    const next = mapFileUrls(val, fileMap, links);
    return { next, changed: next !== val };
  }
  if (Array.isArray(val)) {
    let changed = false;
    const out = val.map((item) => {
      const r = rewriteAttrValue(item, fileMap, links);
      if (r.changed) changed = true;
      return r.next;
    });
    return { next: changed ? out : val, changed };
  }
  if (val && typeof val === 'object') {
    let changed = false;
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
      const r = rewriteAttrValue(v, fileMap, links);
      if (r.changed) changed = true;
      out[k] = r.next;
    }
    return { next: changed ? out : val, changed };
  }
  return { next: val, changed: false };
}

/**
 * Points an imported or copied document at its new files and page ids: block attributes (image, video,
 * PDF and file urls, a PDF block's page), and link marks inside text. Edits the document in place.
 */
export function rewriteDocument(
  doc: Y.Doc,
  fragmentName: string,
  fileMap: Map<string, string>,
  oldPageId: string,
  newPageId: string,
  links?: RewriteLinks
): void {
  const stack: (Y.XmlFragment | Y.XmlElement)[] = [doc.getXmlFragment(fragmentName)];
  while (stack.length > 0) {
    const node = stack.pop()!;
    if (node instanceof Y.XmlElement) {
      for (const [key, value] of Object.entries(node.getAttributes() as Record<string, unknown>)) {
        if (key === 'pageId' && typeof value === 'string') {
          const mapped = links?.pageMap?.get(value) ?? (value === oldPageId ? newPageId : null);
          if (mapped && mapped !== value) node.setAttribute(key, mapped);
        } else if (typeof value === 'string') {
          const next = mapFileUrls(value, fileMap, links);
          if (next !== value) node.setAttribute(key, next);
        }
      }
    }
    for (const child of node.toArray()) {
      if (child instanceof Y.XmlElement) stack.push(child);
      else if (child instanceof Y.XmlText) {
        let pos = 0;
        for (const op of child.toDelta() as { insert: unknown; attributes?: Record<string, unknown> }[]) {
          const len = typeof op.insert === 'string' ? op.insert.length : 1;
          if (op.attributes) {
            const rewritten = rewriteAttrValue(op.attributes, fileMap, links);
            if (rewritten.changed) child.format(pos, len, rewritten.next as Record<string, unknown>);
          }
          pos += len;
        }
      }
    }
  }
}
