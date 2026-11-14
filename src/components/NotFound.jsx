import { Link } from 'react-router'

/**
 * The catch-all, and the reason R2.1's "exactly these routes" still holds.
 *
 * `wrangler.jsonc` sets `not_found_handling: "single-page-application"`, so
 * Cloudflare answers every unknown path with `index.html`. The router therefore
 * receives paths R2.1 does not name whether we want it to or not, and this is
 * how it declines them: a short message, a link back to `/`, and no query of any
 * kind. It is the absence of a route rather than an additional one.
 */
export default function NotFound() {
  return (
    <main className="container-page grid min-h-[70vh] place-items-center py-24">
      <div className="max-w-md text-center">
        <p className="text-xs font-semibold tracking-[0.18em] text-sage-600 uppercase">
          Page not found
        </p>
        <h1 className="mt-4 text-4xl sm:text-5xl">We can&rsquo;t find that page</h1>
        <p className="mt-4 text-lg leading-relaxed text-ink-soft">
          The link may be out of date, or the address may have a typo in it.
        </p>

        <Link
          to="/"
          className="mt-8 inline-flex items-center justify-center rounded-full bg-sage-600 px-8 py-3.5 text-base font-semibold text-ivory shadow-soft transition-all duration-300 hover:-translate-y-0.5 hover:bg-sage-700 hover:shadow-lift"
        >
          Back to Jeevon
        </Link>
      </div>
    </main>
  )
}
