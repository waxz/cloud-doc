// The one import() of the preview's code (see pageCode.ts).
let loading: Promise<typeof import('./PageReader')> | undefined;

export const loadPreview = () => (loading ??= import('./PageReader'));
