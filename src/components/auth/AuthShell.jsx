import { Link } from 'react-router'
import Reveal from '../Reveal'
import { BRAND } from '../../config/site'

/**
 * The frame the three public auth pages share.
 *
 * Deliberately not a new design idiom: the panel is the order form's panel —
 * `rounded-[2rem] border border-sand/80 bg-ivory shadow-soft` — on the same
 * `container-page` gutters, with the same `Reveal` entrance the landing page
 * uses. Every colour and radius comes from the `@theme` block already in
 * `src/index.css`. Nothing is added to it.
 *
 * `Reveal` is used here and on no screen inside `/dashboard` or `/admin`: a
 * form that fades in on a public page is charming, and a data table that does
 * the same in a tool is irritating.
 *
 * @param {object} props
 * @param {string} props.eyebrow      Small caps line above the heading.
 * @param {string} props.title        The `<h1>`.
 * @param {React.ReactNode} [props.intro]
 * @param {React.ReactNode} [props.footer]  Cross-links below the panel.
 * @param {'md'|'lg'} [props.width]   `lg` for the registration form's two columns.
 * @param {React.ReactNode} props.children
 */
export default function AuthShell({
  eyebrow,
  title,
  intro,
  footer,
  width = 'md',
  children,
}) {
  return (
    <main className="border-t border-sand/60 bg-cream/40 py-16 sm:py-24">
      <div className="container-page">
        {/* The brand, and the way back out. The auth pages have no Header, so
            this is the only route back to the marketing site. */}
        <div className="mx-auto mb-10 flex max-w-5xl justify-center">
          <Link
            to="/"
            className="flex shrink-0 items-center rounded-sm transition-opacity hover:opacity-80"
          >
            <img
              src="/logo.png"
              alt={`${BRAND.name} — Care, Nurture, Empower`}
              width="461"
              height="320"
              className="h-16 w-auto mix-blend-multiply sm:h-20"
            />
          </Link>
        </div>

        <div className="mx-auto max-w-2xl text-center">
          <Reveal
            as="p"
            className="text-xs font-semibold tracking-[0.18em] text-sage-600 uppercase"
          >
            {eyebrow}
          </Reveal>
          <Reveal as="h1" delay={60} className="mt-4 text-4xl sm:text-5xl">
            {title}
          </Reveal>
          {intro && (
            <Reveal as="p" delay={120} className="mt-4 text-lg leading-relaxed text-ink-soft">
              {intro}
            </Reveal>
          )}
        </div>

        <Reveal
          delay={160}
          className={`mx-auto mt-12 ${
            width === 'lg' ? 'max-w-4xl' : 'max-w-xl'
          } rounded-[2rem] border border-sand/80 bg-ivory p-6 shadow-soft sm:p-10`}
        >
          {children}
        </Reveal>

        {footer && (
          <div className="mx-auto mt-8 max-w-xl text-center text-sm text-ink-soft">{footer}</div>
        )}
      </div>
    </main>
  )
}
