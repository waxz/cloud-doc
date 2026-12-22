// The one import() of the preview's code (see pageCode.ts).
let loading: Promise<typeof import('./PagePreview')> | undefined;

export const loadPreview = () => (loading ??= import('./PagePreview'));
