import { createClient } from '@supabase/supabase-js'

/**
 * Supabase browser client.
 *
 * Point VITE_SUPABASE_URL / VITE_SUPABASE_ANON_KEY at your local instance in
 * `.env.local` (see `.env.example`). Vite only exposes `VITE_`-prefixed vars to
 * the browser, which is exactly what we want: the anon key is public by design
 * and the real protection lives in the RLS policies in
 * `supabase/migrations/20261020000000_init.sql`.
 *
 * BASE URL. In the browser we always talk to our OWN origin, never directly to
 * VITE_SUPABASE_URL. Both the production Cloudflare Worker (worker/index.js) and
 * the Vite dev server (see vite.config.js) reverse-proxy /auth and /rest to the
 * real Supabase backend. Going through our own origin keeps every request
 * same-origin HTTPS and sidesteps the mixed-content block that fires when the
 * site is served over HTTPS but the self-hosted Supabase speaks HTTP. Outside
 * the browser (tests, Node scripts) there is nothing proxying, so we fall back
 * to the configured URL.
 */
const configuredUrl = import.meta.env.VITE_SUPABASE_URL?.trim()
const anonKey = import.meta.env.VITE_SUPABASE_ANON_KEY?.trim()

const url =
  typeof window !== 'undefined' && window.location?.origin
    ? window.location.origin
    : configuredUrl

/** True when both env vars are present, so the UI can degrade gracefully. */
export const isSupabaseConfigured = Boolean(url && anonKey)

if (!isSupabaseConfigured && import.meta.env.DEV) {
  console.warn(
    '[Jeevon] Supabase is not configured. Copy .env.example to .env.local and ' +
      'set VITE_SUPABASE_URL and VITE_SUPABASE_ANON_KEY, then restart the dev server.',
  )
}

// `createClient` throws on an empty URL, so only build it when configured.
export const supabase = isSupabaseConfigured
  ? createClient(url, anonKey, {
      auth: {
        // Members sign in with a phone-number OTP, so the session must survive a
        // page load and the access token must be renewed before it expires —
        // more so than with a password, because the alternative to a restored
        // session is another SMS, which costs money and patience.
        //
        // Both were false while this was a storefront with no users. Leaving
        // them false now would sign a member out on every page load, and would
        // let the token expire mid-session, where the resulting 401s look like
        // RLS bugs rather than an expired token.
        persistSession: true,
        autoRefreshToken: true,
      },
    })
  : null
