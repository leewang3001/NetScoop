import { defineConfig, type Plugin } from 'vite';
import { resolve } from 'node:path';

/**
 * Dev-only CSP relaxation: Vite's HMR websocket lives on 127.0.0.1:5174 / localhost:5174.
 * The production build (index.html source) keeps `connect-src 'self'` with no ws sources.
 */
function devCspPlugin(): Plugin {
  return {
    name: 'netscoop-dev-csp',
    apply: 'serve',
    transformIndexHtml(html) {
      return html.replace(
        "connect-src 'self'",
        "connect-src 'self' ws://127.0.0.1:5174 ws://localhost:5174",
      );
    },
  };
}

// Renderer-only Vite build. Main/preload bundles are built with esbuild (scripts/build.mjs).
export default defineConfig({
  root: resolve(__dirname, 'src/renderer'),
  base: './',
  plugins: [devCspPlugin()],
  server: {
    port: 5174,
    strictPort: true,
  },
  build: {
    outDir: resolve(__dirname, 'dist/renderer'),
    emptyOutDir: true,
    target: 'chrome130',
    sourcemap: false,
  },
});
