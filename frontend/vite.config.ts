import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import { VitePWA } from 'vite-plugin-pwa'
import path from 'node:path'

export default defineConfig(({ mode }) => ({
  build: { reportCompressedSize: false },
  plugins: [
    react(),
    VitePWA({
      registerType: 'autoUpdate',
      // WHY: Manual registration in src/lib/service-worker-updates.ts needs
      // updateViaCache 'none' plus a periodic /sw.js re-check; the injected
      // script registers once and can be answered from the HTTP cache.
      injectRegister: false,
      includeAssets: ['favicon.svg', 'apple-touch-icon.png'],
      manifest: {
        name: '9Drive',
        short_name: '9Drive',
        description: 'Manage files, photos and videos across Google Drive and S3.',
        theme_color: '#f9f7ee',
        background_color: '#f9f7ee',
        display: 'standalone',
        display_override: ['window-controls-overlay', 'standalone'],
        start_url: '/all-files',
        scope: '/',
        orientation: 'portrait-primary',
        icons: [
          { src: '/pwa-192x192.png', sizes: '192x192', type: 'image/png', purpose: 'any' },
          { src: '/pwa-512x512.png', sizes: '512x512', type: 'image/png', purpose: 'any' },
          { src: '/maskable-icon.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
        ],
      },
      workbox: {
        // Precache only the static application shell. Never add runtime caching
        // for authenticated API, thumbnail or other private media responses.
        globPatterns: ['**/*.{js,css,html,svg,ico,png,webp,woff2}'],
        // Streaming already needs a network. Do not download player chunks
        // on service-worker install for users who only browse images.
        globIgnores: ['assets/{hls,hls.light,MediaControls,VideoPlayer}-*'],
        runtimeCaching: [],
        navigateFallbackDenylist: [
          /^\/(api|auth|connected-accounts|files|folders|health|invites|library|media-worker|provider-configs|public|ready|storage|system|uploads|worker)(\/|$)/,
        ],
      },
    }),
  ],
  resolve: {
    alias: {
      // WHY: Generated fMP4 uses a single H.264/AAC program; no alternate audio, DRM, or HLS subtitles.
      'hls.js': 'hls.js/light',
      '@admin-extension': path.resolve(__dirname, mode === 'ai'
        ? './src/modules/ai/settings-machine-learning.tsx'
        : './src/admin-extension.ts'),
      '@file-image-tasks': path.resolve(__dirname, mode === 'ai'
        ? './src/modules/ai/file-image-task-composition.ts'
        : './src/file-image-tasks.ts'),
      '@people-extension': path.resolve(__dirname, mode === 'ai'
        ? './src/modules/ai/people-composition.ts'
        : './src/people-extension.ts'),
      '@': path.resolve(__dirname, './src'),
    },
  },
}))
