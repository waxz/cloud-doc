/**
 * App themes. Each one is a light or dark colour scheme, and the special ones add a set of CSS
 * overrides (themes.css) keyed on <html data-theme>. The choice is remembered per browser.
 */
export const THEMES = [
  { id: 'auto', label: 'System', hint: 'Follows your device', scheme: 'auto', swatch: 'linear-gradient(135deg, #fafbfc 50%, #0b0e14 50%)', accent: '#6366f1' },
  { id: 'light', label: 'Light', hint: 'Clean studio', scheme: 'light', swatch: '#fafbfc', accent: '#4f46e5' },
  { id: 'dark', label: 'Dark', hint: 'Obsidian and indigo', scheme: 'dark', swatch: '#0b0e14', accent: '#6366f1' },
  { id: 'paper', label: 'Paper', hint: 'Warm pages, serif ink', scheme: 'light', swatch: '#f4ecd8', accent: '#8a4b2a' },
  { id: 'newsletter', label: 'Newsletter', hint: 'Editorial headlines', scheme: 'light', swatch: '#fffdf9', accent: '#b4232c' },
  { id: 'hacker', label: 'Hacker', hint: 'Green phosphor terminal', scheme: 'dark', swatch: '#050805', accent: '#35e06f' },
] as const;

export type ThemeId = (typeof THEMES)[number]['id'];

const KEY = 'cloud-doc-theme';
/** Where Mantine keeps the light/dark choice; read it for people who picked one before themes existed. */
const SCHEME_KEY = 'mantine-color-scheme-value';

export function storedTheme(): ThemeId {
  try {
    const saved = localStorage.getItem(KEY) ?? localStorage.getItem(SCHEME_KEY);
    return THEMES.find((t) => t.id === saved)?.id ?? 'auto';
  } catch {
    return 'auto';
  }
}

/** Marks the page with the theme and remembers it; the caller sets the returned colour scheme. */
export function applyTheme(id: ThemeId): 'auto' | 'light' | 'dark' {
  const theme = THEMES.find((t) => t.id === id) ?? THEMES[0];
  const root = document.documentElement;
  if (theme.id === 'auto' || theme.id === 'light' || theme.id === 'dark') delete root.dataset.theme;
  else root.dataset.theme = theme.id;
  try {
    localStorage.setItem(KEY, theme.id);
  } catch {
    /* not remembered */
  }
  return theme.scheme;
}

/** Before the first render, so a reload does not flash the default colours. */
export function restoreTheme(): void {
  const scheme = applyTheme(storedTheme());
  try {
    localStorage.setItem(SCHEME_KEY, scheme);
  } catch {
    /* not remembered */
  }
}
