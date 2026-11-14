import { defineConfig, loadEnv } from 'vite'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'

// https://vite.dev/config/
export default defineConfig(({ mode }) => {
  // The app talks to its own origin for Supabase (see src/lib/supabase.js), so
  // in dev the Vite server must proxy the Supabase paths to the real backend —
  // the same job worker/index.js does in production. Target comes from
  // VITE_SUPABASE_URL; loadEnv reads it without the VITE_ allow-list filter.
  const env = loadEnv(mode, process.cwd(), '')
  const target = env.VITE_SUPABASE_URL || 'http://127.0.0.1:54321'

  const proxyOptions = { target, changeOrigin: true, secure: false, ws: true }
  const proxy = Object.fromEntries(
    ['/auth', '/rest', '/storage', '/functions', '/realtime'].map((path) => [path, proxyOptions]),
  )

  return {
    plugins: [react(), tailwindcss()],
    server: {
      port: 5173,
      open: true,
      proxy,
    },
  }
})
