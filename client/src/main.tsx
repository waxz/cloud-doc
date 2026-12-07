import '@mantine/core/styles.css';
import '@blocknote/core/fonts/inter.css';
import '@blocknote/mantine/style.css';
import './styles.css';
import { MantineProvider, createTheme } from '@mantine/core';
import { createRoot } from 'react-dom/client';
import { App } from './App';
import { syncVisualViewport } from './viewport';

syncVisualViewport();

const SITE_FONT = "'Charter', 'Source Serif 4', Georgia, 'Iowan Old Style', Cambria, 'Noto Serif', serif";

const theme = createTheme({
  fontFamily: SITE_FONT,
  headings: {
    fontFamily: SITE_FONT,
    fontWeight: '650',
  },
  primaryColor: 'blue',
  defaultRadius: 'md',
  components: {
    Modal: {
      defaultProps: {
        radius: 'lg',
        overlayProps: { backgroundOpacity: 0.35, blur: 3 },
      },
    },
    Menu: { defaultProps: { shadow: 'md', radius: 'md' } },
    Popover: { defaultProps: { shadow: 'md', radius: 'md' } },
    Tooltip: { defaultProps: { openDelay: 350, withArrow: true } },
  },
});

// No StrictMode: its double mount would tear down the live sync connection.
createRoot(document.getElementById('root')!).render(
  <MantineProvider defaultColorScheme="auto" theme={theme}>
    <App />
  </MantineProvider>
);
