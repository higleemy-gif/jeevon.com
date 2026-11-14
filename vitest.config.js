import { defineConfig } from 'vitest/config'

// Three projects, because the risks live in three different places: pure logic in
// Node, guards and rendering in a DOM, and invariants in Postgres.
//
// Every project `extends` the existing vite.config.js rather than redeclaring the
// React and Tailwind plugins, so tests resolve modules, JSX and CSS imports exactly
// as `npm run build` does. vite.config.js is never modified by the test setup.
export default defineConfig({
  test: {
    projects: [
      {
        extends: './vite.config.js',
        test: {
          name: 'unit',
          environment: 'node',
          include: ['tests/unit/**/*.test.{js,jsx}'],
        },
      },
      {
        extends: './vite.config.js',
        test: {
          name: 'dom',
          environment: 'jsdom',
          globals: true,
          setupFiles: ['./tests/setup/dom.js'],
          include: ['tests/dom/**/*.test.{js,jsx}'],
          // The landing-page baseline must be hermetic: `useProducts` falls back
          // to FALLBACK_PRODUCTS only while Supabase is unconfigured, and a
          // snapshot taken against a live catalogue would be a snapshot of
          // whatever rows the database held that day.
          //
          // That used to be free, because there was no `.env`. There is one now,
          // carrying the real VITE_SUPABASE_URL and VITE_SUPABASE_ANON_KEY — and
          // Vite loads `.env` in every mode, test included, so the dom project
          // silently acquired a configured Supabase client. Blanking the two vars
          // here restores hermeticity by construction rather than by luck: the
          // `expect(isSupabaseConfigured).toBe(false)` guard in the baseline file
          // keeps its meaning and still fails loudly if this ever stops working.
          //
          // Only the dom project is affected. The db project reads the real
          // connection strings, which are not VITE_-prefixed.
          env: {
            VITE_SUPABASE_URL: '',
            VITE_SUPABASE_ANON_KEY: '',
          },
        },
      },
      {
        extends: './vite.config.js',
        test: {
          name: 'db',
          environment: 'node',
          include: ['tests/db/**/*.test.{js,jsx}'],
          // The db files truncate shared tables and the concurrency tests need
          // deterministic control of who holds which row lock, so files must not
          // race each other.
          fileParallelism: false,

          // The database is remote (Hostinger VPS): ~107ms per round trip and
          // ~500ms to connect. A test that builds an active member needs a parent,
          // an E-PIN and a placement, so 25+ round trips is normal. Vitest's 5s
          // default is a latency artefact, not a real hang.
          testTimeout: 30000,
          hookTimeout: 60000,
        },
      },
    ],
  },
})
