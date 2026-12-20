import { createReactBlockSpec } from '@blocknote/react';
import {
  IconBookmark,
  IconCalendar,
  IconCheck,
  IconEdit,
  IconExternalLink,
  IconQuote,
  IconWorld,
  IconX,
} from '@tabler/icons-react';
import { useEffect, useMemo, useState } from 'react';

export interface BookmarkBlockProps {
  url: string;
  title: string;
  note: string;
  keywords: string;
  host: string;
  savedAt: string;
}

/** Validates an external bookmark link URL (`http://` or `https://`). */
export function isSafeBookmarkUrl(raw: string): boolean {
  return /^https?:\/\//i.test(raw.trim());
}

/** Splits comma- or space-separated keyword strings into deduplicated normalized tags (without `#`). */
export function parseBookmarkKeywords(raw: string): string[] {
  if (!raw.trim()) return [];
  const parts = raw.includes(',') ? raw.split(',') : raw.split(/\s+/);
  const seen = new Set<string>();
  const out: string[] = [];
  for (const part of parts) {
    const clean = part
      .trim()
      .replace(/^#+/, '')
      .replace(/\s+/g, '-')
      .replace(/[^\p{L}\p{N}_-]+/gu, '')
      .slice(0, 48)
      .toLocaleLowerCase();
    if (!clean || !/\p{L}|\p{N}/u.test(clean) || seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
    if (out.length >= 20) break;
  }
  return out;
}

/** Extracts display hostname from explicit `host` prop or falls back to parsing `url`. */
export function resolveBookmarkHost(url: string, explicitHost: string): string {
  const trimmedHost = explicitHost.trim();
  if (trimmedHost) return trimmedHost;
  try {
    return new URL(url).hostname;
  } catch {
    return '';
  }
}

interface BookmarkCardViewProps {
  props: BookmarkBlockProps;
  editable: boolean;
  onUpdate: (next: Partial<BookmarkBlockProps>) => void;
  onKeywordClick?: (keyword: string) => void;
}

/**
 * Renders a clipped bookmark as a callout-style card with domain/date metadata,
 * primary link title, quote-styled note callout, clickable `#keyword` tags,
 * and inline editing in Edit mode.
 */
export function BookmarkCardView({ props, editable, onUpdate, onKeywordClick }: BookmarkCardViewProps) {
  const safeUrl = isSafeBookmarkUrl(props.url) ? props.url.trim() : '';
  const title = props.title.trim() || safeUrl || 'Untitled bookmark';
  const note = props.note.trim();
  const displayHost = useMemo(() => resolveBookmarkHost(safeUrl, props.host), [safeUrl, props.host]);
  const keywordList = useMemo(() => parseBookmarkKeywords(props.keywords), [props.keywords]);

  const [editing, setEditing] = useState(false);
  const [draftTitle, setDraftTitle] = useState(props.title);
  const [draftUrl, setDraftUrl] = useState(props.url);
  const [draftNote, setDraftNote] = useState(props.note);
  const [draftKeywords, setDraftKeywords] = useState(props.keywords);

  useEffect(() => {
    if (!editable && editing) setEditing(false);
  }, [editable, editing]);

  useEffect(() => {
    if (!editing) return;
    document.body.classList.add('is-editing-bookmark');
    return () => document.body.classList.remove('is-editing-bookmark');
  }, [editing]);

  const startEdit = () => {
    setDraftTitle(props.title);
    setDraftUrl(props.url);
    setDraftNote(props.note);
    setDraftKeywords(props.keywords);
    setEditing(true);
  };

  const saveEdit = () => {
    const nextUrl = draftUrl.trim();
    const nextHost = resolveBookmarkHost(nextUrl, '');
    onUpdate({
      title: draftTitle.trim() || nextUrl || 'Untitled bookmark',
      url: nextUrl,
      note: draftNote.trim(),
      keywords: parseBookmarkKeywords(draftKeywords).join(', '),
      host: nextHost,
    });
    window.dispatchEvent(new CustomEvent('cloud-doc-bookmark-updated'));
    setEditing(false);
  };

  const triggerKeyword = (kw: string) => {
    const lower = kw.toLocaleLowerCase();
    if (onKeywordClick) {
      onKeywordClick(lower);
    } else {
      window.dispatchEvent(new CustomEvent('cloud-doc-filter-keyword', { detail: { keyword: lower } }));
    }
  };

  return (
    <div
      className={`bookmark-card${editing ? ' is-editing' : ''}`}
      contentEditable={false}
      onMouseDown={(e) => e.stopPropagation()}
      onClick={(e) => e.stopPropagation()}
    >
      <div className="bookmark-card-callout-head">
        <div className="bookmark-card-badges">
          <span className="bookmark-card-callout-badge">
            <IconBookmark size={13} stroke={2} />
            <span>Bookmark</span>
          </span>
          {displayHost && (
            <span className="bookmark-card-host" title={displayHost}>
              <IconWorld size={12} stroke={1.8} />
              <span>{displayHost}</span>
            </span>
          )}
          {props.savedAt && (
            <span className="bookmark-card-date" title={`Saved ${props.savedAt}`}>
              <IconCalendar size={12} stroke={1.8} />
              <span>{props.savedAt}</span>
            </span>
          )}
        </div>
        <div className="bookmark-card-actions">
          {editable && !editing && (
            <button
              type="button"
              className="bookmark-card-btn"
              onClick={startEdit}
              title="Edit bookmark & note"
              aria-label="Edit bookmark"
            >
              <IconEdit size={13} stroke={1.8} />
              <span>{note ? 'Edit' : 'Add note'}</span>
            </button>
          )}
          {safeUrl && (
            <button
              type="button"
              className="bookmark-card-btn bookmark-card-open-btn"
              onClick={() => window.open(safeUrl, '_blank', 'noopener,noreferrer')}
              title={`Open ${safeUrl}`}
              aria-label="Open bookmark URL"
            >
              <span>Open</span>
              <IconExternalLink size={13} stroke={1.9} />
            </button>
          )}
        </div>
      </div>

      {editing ? (
        <div className="bookmark-card-editor">
          <div className="bookmark-card-edit-row">
            <label className="bookmark-card-edit-label">
              <span>Title</span>
              <input
                type="text"
                className="bookmark-card-input"
                value={draftTitle}
                onChange={(e) => setDraftTitle(e.target.value)}
                placeholder="Bookmark title"
              />
            </label>
            <label className="bookmark-card-edit-label">
              <span>URL</span>
              <input
                type="url"
                className="bookmark-card-input"
                value={draftUrl}
                onChange={(e) => setDraftUrl(e.target.value)}
                placeholder="https://example.com"
              />
            </label>
          </div>
          <label className="bookmark-card-edit-label">
            <span>Note (callout quote)</span>
            <textarea
              className="bookmark-card-textarea"
              rows={3}
              value={draftNote}
              onChange={(e) => setDraftNote(e.target.value)}
              placeholder="Write a quote, takeaway, or summary note…"
            />
          </label>
          <label className="bookmark-card-edit-label">
            <span>Keywords</span>
            <input
              type="text"
              className="bookmark-card-input"
              value={draftKeywords}
              onChange={(e) => setDraftKeywords(e.target.value)}
              placeholder="reading, research, ai"
            />
          </label>
          <div className="bookmark-card-edit-actions">
            <button type="button" className="bookmark-card-btn is-primary" onClick={saveEdit}>
              <IconCheck size={13} stroke={2} />
              <span>Save</span>
            </button>
            <button type="button" className="bookmark-card-btn" onClick={() => setEditing(false)}>
              <IconX size={13} stroke={2} />
              <span>Cancel</span>
            </button>
          </div>
        </div>
      ) : (
        <div className="bookmark-card-body">
          <div className="bookmark-card-title-row">
            {safeUrl ? (
              <a
                className="bookmark-card-title"
                href={safeUrl}
                target="_blank"
                rel="noopener noreferrer"
                onClick={(e) => e.stopPropagation()}
              >
                {title}
              </a>
            ) : (
              <span className="bookmark-card-title">{title}</span>
            )}
          </div>
          {props.url && <div className="bookmark-card-url" title={props.url}>{props.url}</div>}

          {note && (
            <blockquote className="bookmark-card-quote">
              <div className="bookmark-card-quote-label">
                <IconQuote size={13} stroke={2} />
                <span>Note</span>
              </div>
              <p className="bookmark-card-quote-text">{note}</p>
            </blockquote>
          )}

          {keywordList.length > 0 && (
            <div className="bookmark-card-tags">
              {keywordList.map((kw) => (
                <button
                  key={kw}
                  type="button"
                  className="html-keyword-chip bookmark-keyword-chip"
                  title={`Filter by #${kw}`}
                  onClick={(e) => {
                    e.stopPropagation();
                    triggerKeyword(kw);
                  }}
                >
                  {`#${kw}`}
                </button>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

/** Creates the BlockNote `bookmark` block spec shared by the web app and extension note editor. */
export function createBookmarkBlockSpec(options?: { onKeywordClick?: (keyword: string) => void }) {
  return createReactBlockSpec(
    {
      type: 'bookmark',
      propSchema: {
        url: { default: '' as const },
        title: { default: '' as const },
        note: { default: '' as const },
        keywords: { default: '' as const },
        host: { default: '' as const },
        savedAt: { default: '' as const },
      },
      content: 'none',
    },
    {
      render: ({ block, editor }) => (
        <BookmarkCardView
          props={block.props}
          editable={Boolean(editor?.isEditable)}
          onKeywordClick={options?.onKeywordClick}
          onUpdate={(next) => {
            if (!editor?.isEditable) return;
            editor.updateBlock(block, {
              type: 'bookmark',
              props: { ...block.props, ...next },
            });
          }}
        />
      ),
    }
  );
}
