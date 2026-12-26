// Mantine's base styles; each component's own come with its code (see mantineStylesPerComponent in vite.config.ts).
import 'virtual:mantine-styles';
import '@blocknote/core/fonts/inter.css';
// BlockNote's own rules only: its style.css also carries a second copy of every Mantine component style, already loaded above.
import '@blocknote/mantine/blocknoteStyles.css';
import './styles.css';
import './sidebar.css';
import './modern.css';
import './themes.css';
import { MantineProvider, createTheme, type MantineColorsTuple } from '@mantine/core';
import { createRoot } from 'react-dom/client';
import { App } from './App';
import { startPageEarly } from './early';
import { retireFirstView } from './firstView';
import { lateStyles } from './lateStyles';
import { watchBrowserErrors } from './errorLog';
import { restoreTheme } from './themes';
import { syncVisualViewport } from './viewport';

syncVisualViewport();
watchBrowserErrors();
restoreTheme();
startPageEarly();
retireFirstView();

// 'Inter Fallback': see styles.css
const UI_FONT = "'Inter', 'Inter Fallback', -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif";

// Signature Electric Indigo accent ramp (crisp studio feel in both light and dark modes).
const studioIndigo: MantineColorsTuple = [
  '#eef2ff',
  '#e0e7ff',
  '#c7d2fe',
  '#a5b4fc',
  '#818cf8',
  '#6366f1',
  '#4f46e5',
  '#4338ca',
  '#3730a3',
  '#312e81',
];

// Deep Obsidian-Slate dark surfaces (replaces flat charcoal Mantine defaults).
const obsidianDark: MantineColorsTuple = [
  '#e2e8f0',
  '#cbd5e1',
  '#94a3b8',
  '#64748b',
  '#334155',
  '#232b3b',
  '#19202e',
  '#131823',
  '#0f131b',
  '#0b0e14',
];

const theme = createTheme({
  fontFamily: UI_FONT,
  headings: {
    fontFamily: UI_FONT,
    fontWeight: '650',
  },
  colors: {
    indigo: studioIndigo,
    dark: obsidianDark,
  },
  primaryColor: 'indigo',
  primaryShade: { light: 6, dark: 5 },
  defaultRadius: 'md',
  components: {
    Button: { defaultProps: { radius: 'md' } },
    ActionIcon: { defaultProps: { radius: 'md' } },
    CloseButton: { defaultProps: { radius: 'md' } },
    Modal: {
      defaultProps: {
        radius: 'lg',
        overlayProps: { backgroundOpacity: 0.42, blur: 5 },
      },
    },
    Menu: { defaultProps: { shadow: 'md', radius: 'md' } },
    Popover: { defaultProps: { shadow: 'md', radius: 'md' } },
    Tooltip: { defaultProps: { openDelay: 350, withArrow: true } },
  },
});

// No StrictMode: its double mount would tear down the live sync connection.
void lateStyles().then(() =>
  createRoot(document.getElementById('root')!).render(
    <MantineProvider defaultColorScheme="auto" theme={theme}>
      <App />
    </MantineProvider>
  )
);
