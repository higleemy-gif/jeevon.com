/**
 * Cloudflare Worker: serves the built SPA and reverse-proxies the Supabase API.
 *
 * WHY THIS EXISTS. The site is served over HTTPS on *.workers.dev, but the
 * self-hosted Supabase backend only speaks HTTP. A browser refuses to let an
 * HTTPS page call an HTTP API (mixed-content), so the frontend points at its
 * OWN origin and this Worker forwards the Supabase paths to the real backend
 * server-side, where the http/https rule does not apply. The anon key still
 * travels from the browser in the `apikey` / `Authorization` headers and is
 * validated by the backend exactly as before — the proxy only changes the hop,
 * not the auth.
 *
 * Requires `run_worker_first: true` in wrangler.jsonc, otherwise the static
 * asset layer answers `/rest/v1/...` with index.html (the SPA fallback) before
 * this code ever runs.
 */

// Paths owned by Supabase: PostgREST (/rest), GoTrue (/auth), Storage, Edge
// Functions, Realtime. Everything else is a static asset or an SPA route.
const API_PREFIXES = ['/auth/', '/rest/', '/storage/', '/functions/', '/realtime/']

export default {
  async fetch(request, env) {
    const url = new URL(request.url)

    if (API_PREFIXES.some((prefix) => url.pathname.startsWith(prefix))) {
      const backend = String(env.SUPABASE_ORIGIN || '').replace(/\/+$/, '')
      if (!backend) return new Response('SUPABASE_ORIGIN is not configured', { status: 500 })

      const target = backend + url.pathname + url.search

      const headers = new Headers(request.headers)
      // Drop the incoming Host (jeevon-com.workers.dev); the runtime sets Host
      // from the target URL, which is what the backend gateway routes on.
      headers.delete('host')

      const method = request.method
      const hasBody = method !== 'GET' && method !== 'HEAD'

      return fetch(target, {
        method,
        headers,
        redirect: 'manual',
        body: hasBody ? await request.arrayBuffer() : undefined,
      })
    }

    // Not an API path: serve static assets. ASSETS applies the SPA fallback
    // (not_found_handling) for unknown routes.
    return env.ASSETS.fetch(request)
  },
}
