export interface ReadingSettings {
  fontSize: number;
  lineHeight: number;
  fontFamily: 'auto' | 'serif' | 'sans';
}

export const READING_SETTINGS_KEY = 'cloud-doc-reading-settings';

export function defaultReadingSettings(): ReadingSettings {
  const mobile = window.matchMedia('(max-width: 48em)').matches;
  return { fontSize: mobile ? 16 : 19, lineHeight: mobile ? 1.65 : 1.8, fontFamily: 'auto' };
}

export function loadReadingSettings(): ReadingSettings {
  const defaults = defaultReadingSettings();
  try {
    const stored = JSON.parse(localStorage.getItem(READING_SETTINGS_KEY) ?? 'null') as Partial<ReadingSettings> | null;
    if (
      stored
      && Number.isInteger(stored.fontSize) && stored.fontSize! >= 16 && stored.fontSize! <= 24
      && Number.isFinite(stored.lineHeight) && stored.lineHeight! >= 1.5 && stored.lineHeight! <= 2.2
    ) {
      const fontFamily = stored.fontFamily === 'serif' || stored.fontFamily === 'sans' ? stored.fontFamily : 'auto';
      return { fontSize: stored.fontSize!, lineHeight: stored.lineHeight!, fontFamily };
    }
  } catch {
    // Reading preferences are optional when browser storage is unavailable or malformed.
  }
  return defaults;
}
