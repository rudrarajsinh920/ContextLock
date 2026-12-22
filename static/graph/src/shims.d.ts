/// <reference types="vite/client" />
// @types/react-dom is not installed (no new dependency); only what main.tsx uses.
declare module 'react-dom/client' { export function createRoot(el: Element): { render(node: unknown): void } }
