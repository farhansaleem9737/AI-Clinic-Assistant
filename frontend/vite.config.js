import react from '@vitejs/plugin-react'
import { loadEnv } from 'vite'
import { defineConfig } from 'vitest/config'

// https://vite.dev/config/
export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), '')
  // The build id in diagnostics (D137): Vercel's commit, or VITE_APP_BUILD, or "local".
  const build = (env.VITE_APP_BUILD || env.VERCEL_GIT_COMMIT_SHA || 'local').slice(0, 12)
  return {
    plugins: [react()],
    define: { __APP_BUILD__: JSON.stringify(build) },
    server: {
      // Allow Cloudflare quick-tunnel hostnames (npx cloudflared tunnel ...)
      // so the dev server can be shared for demos/testing on other devices.
      allowedHosts: ['.trycloudflare.com'],
      // The browser only ever talks to the Vite origin; /api is forwarded to
      // FastAPI. Same-origin in development mirrors Nginx in production and
      // lets the SameSite=Strict refresh cookie work (docs/ARCHITECTURE.md D20).
      proxy: {
        '/api': {
          target: env.VITE_API_PROXY_TARGET || 'http://127.0.0.1:8000',
          changeOrigin: true,
          // Live updates (D122): /api/v1/ws is a WebSocket, forwarded too.
          ws: true,
        },
      },
    },
    test: {
      environment: 'jsdom',
      setupFiles: './src/test/setup.js',
      env: { VITE_API_BASE_URL: '/api/v1' },
      // Tests that type into forms take seconds on a busy machine; the 5s
      // default made them fail intermittently.
      testTimeout: 20000,
    },
  }
})
