import { defaultClientConditions, defineConfig } from 'vite';

export default defineConfig({
  resolve: { conditions: ['source', ...defaultClientConditions] },
  build: {
    // The panel's Content-Security-Policy allows files of its own server only: no `data:` images or inline scripts.
    assetsInlineLimit: 0,
    modulePreload: { polyfill: false },
  },
});
