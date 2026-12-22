import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
// base './' because Forge serves a Custom UI resource from a path it chooses. No inline script is emitted.
// `--mode demo` builds into build-demo with synthetic data for local browser tests only; the manifest points at build/.
export default defineConfig(({ mode }) => ({
  base: './', plugins: [react()],
  build: { outDir: mode === 'demo' ? 'build-demo' : 'build', assetsInlineLimit: 0 },
}));
