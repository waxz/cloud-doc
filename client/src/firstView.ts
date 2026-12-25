// The page the Worker drew into the first answer (worker/first-view.ts) stays on top until the app shows the page itself,
// then goes, leaving the app's page at the same scroll position. If the app never gets there (an error, another address),
// it goes when the address changes, or after 20 s at most.
import { onPageReady, onReaderDrawn } from './pageReady';

export function retireFirstView() {
  const view = document.getElementById('first-view');
  if (!view) return;
  const offs: (() => void)[] = [];
  const retire = () => {
    offs.forEach((off) => off());
    const from = view.querySelector<HTMLElement>('.first-view-main');
    const to = document.querySelector<HTMLElement>('#root .main');
    if (from && to && from.scrollTop > 0) to.scrollTop = from.scrollTop;
    view.remove();
  };
  offs.push(onReaderDrawn(retire), onPageReady(retire));
  window.addEventListener('popstate', retire);
  offs.push(() => window.removeEventListener('popstate', retire));
  const timer = setTimeout(retire, 20_000);
  offs.push(() => clearTimeout(timer));
}
