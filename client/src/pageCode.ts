// The one import() of the page screen's code, shared by React.lazy and the early start in main.tsx.
// (Only one: an old Safari that fails to run a chunk once can answer a second import() with a half-run module.)
let loading: Promise<typeof import('./PageView')> | undefined;

export const loadPageView = () => (loading ??= import('./PageView'));
