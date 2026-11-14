import { useEffect, useState } from 'react'
import { Link } from 'react-router'
import { BRAND } from '../config/site'
import { MenuIcon, CloseIcon } from './icons'

const NAV_LINKS = [
  { label: 'Products', href: '#products' },
  { label: 'About', href: '#about' },
  { label: 'Contact', href: '#contact' },
]

/**
 * Sticky site header.
 *
 * Starts transparent over the hero, then picks up a frosted background and a
 * hairline border once the page scrolls — keeps the hero airy without ever
 * losing contrast on the nav text.
 */
export default function Header() {
  const [scrolled, setScrolled] = useState(false)
  const [menuOpen, setMenuOpen] = useState(false)

  useEffect(() => {
    const onScroll = () => setScrolled(window.scrollY > 16)
    onScroll()
    window.addEventListener('scroll', onScroll, { passive: true })
    return () => window.removeEventListener('scroll', onScroll)
  }, [])

  // Close the mobile menu with Escape for keyboard users.
  useEffect(() => {
    if (!menuOpen) return
    const onKeyDown = (event) => {
      if (event.key === 'Escape') setMenuOpen(false)
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [menuOpen])

  return (
    <header
      className={`sticky top-0 z-50 transition-colors duration-300 ${
        scrolled || menuOpen
          ? 'border-b border-sand/70 bg-ivory/85 backdrop-blur-md'
          : 'border-b border-transparent'
      }`}
    >
      {/* Taller than a typical header because the logo is a stacked lockup:
          it needs real height for the wordmark and tagline to stay legible. */}
      <div className="container-page flex h-24 items-center justify-between gap-4 sm:h-28">
        {/* Brand */}
        {/* The complete logo — mark, wordmark and tagline. No accompanying text
            because the artwork already contains the brand name.
            `mix-blend-multiply` melts the artwork's near-white background into
            the ivory header so it reads as transparent. */}
        <a
          href="#top"
          className="flex shrink-0 items-center rounded-sm transition-opacity hover:opacity-80"
        >
          <img
            src="/logo.png"
            alt={`${BRAND.name} — Care, Nurture, Empower`}
            width="461"
            height="320"
            className="h-16 w-auto mix-blend-multiply sm:h-20"
          />
        </a>

        {/* Desktop nav */}
        <nav aria-label="Main" className="hidden items-center gap-9 md:flex">
          {NAV_LINKS.map((link) => (
            <a
              key={link.href}
              href={link.href}
              className="relative rounded-sm py-1 text-sm font-medium text-ink-soft transition-colors hover:text-ink after:absolute after:inset-x-0 after:-bottom-0.5 after:h-px after:origin-left after:scale-x-0 after:bg-sage-500 after:transition-transform after:duration-300 hover:after:scale-x-100"
            >
              {link.label}
            </a>
          ))}
          <Link
            to="/register"
            className="rounded-full bg-sage-600 px-5 py-2.5 text-sm font-semibold text-ivory shadow-soft transition-all duration-300 hover:-translate-y-0.5 hover:bg-sage-700 hover:shadow-lift"
          >
            Join Now
          </Link>
          <Link
            to="/login"
            className="text-sm font-medium text-ink-soft transition-colors hover:text-ink"
          >
            Sign in
          </Link>
        </nav>

        {/* Mobile menu toggle */}
        <button
          type="button"
          onClick={() => setMenuOpen((open) => !open)}
          aria-expanded={menuOpen}
          aria-controls="mobile-nav"
          aria-label={menuOpen ? 'Close menu' : 'Open menu'}
          className="grid size-11 place-items-center rounded-full text-ink transition-colors hover:bg-cream md:hidden"
        >
          {menuOpen ? <CloseIcon className="size-6" /> : <MenuIcon className="size-6" />}
        </button>
      </div>

      {/* Mobile nav panel */}
      <div
        id="mobile-nav"
        hidden={!menuOpen}
        className="border-t border-sand/70 bg-ivory/95 backdrop-blur-md md:hidden"
      >
        <nav aria-label="Main" className="container-page flex flex-col gap-1 py-4">
          {NAV_LINKS.map((link) => (
            <a
              key={link.href}
              href={link.href}
              onClick={() => setMenuOpen(false)}
              className="rounded-xl px-2 py-3 text-base font-medium text-ink-soft transition-colors hover:bg-cream hover:text-ink"
            >
              {link.label}
            </a>
          ))}
          <Link
            to="/register"
            onClick={() => setMenuOpen(false)}
            className="mt-2 rounded-full bg-sage-600 px-5 py-3 text-center text-base font-semibold text-ivory transition-colors hover:bg-sage-700"
          >
            Join Now
          </Link>
          <Link
            to="/login"
            onClick={() => setMenuOpen(false)}
            className="rounded-full border border-sand px-5 py-3 text-center text-base font-semibold text-ink transition-colors hover:bg-cream"
          >
            Sign in
          </Link>
        </nav>
      </div>
    </header>
  )
}
