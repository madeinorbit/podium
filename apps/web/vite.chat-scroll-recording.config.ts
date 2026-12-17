/** Production build of the chat scroll recording page (POD-9015). */
import { resolve } from 'node:path'
import { defineConfig, mergeConfig } from 'vite'
import { standardDecorators } from '../../scripts/vite-standard-decorators'
import base from './vite.sidebar-pool-perf.config'

export default defineConfig(
  mergeConfig(base, {
    // As in vite.config.ts: worker bundles need the decorator transform too, or
    // WebKit rejects them ("Invalid character: '@'"); Chromium runs them natively.
    worker: { plugins: () => [standardDecorators()] },
    build: {
      minify: true,
      rollupOptions: {
        input: resolve(import.meta.dirname, 'test/chat-scroll-recording.browser.html'),
      },
    },
  }),
)
