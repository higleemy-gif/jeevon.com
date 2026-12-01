/**
 * Brand + contact copy in one place.
 * Replace these placeholders with your real details — nothing else needs editing.
 */
export const BRAND = {
  name: 'Jeevon',
  tagline: 'Clean skincare. Honest healthcare.',
  description:
    'Dermatologist-safe formulas and everyday health essentials, sourced genuine and delivered to your door.',
}

/**
 * Pricing.
 *
 * Every product currently sells at one flat price. This is the single place to
 * change it. If you ever want per-product pricing instead, set `price` on the
 * row in the `products` table — a product's own price always wins over this.
 */
export const DEFAULT_UNIT_PRICE = 2999

/* -------------------------------------------------------------------------- */
/* WhatsApp — where order notifications are sent                              */
/* -------------------------------------------------------------------------- */

/**
 * The number that receives every order.
 *
 * Rules: digits only, country code first, no `+`, spaces, dashes or brackets.
 *   +91 98765 43210  ->  '919876543210'
 *   +1 (415) 555-0132 ->  '14155550132'
 *
 * You can also set it without editing this file, via `.env.local`:
 *   VITE_WHATSAPP_NUMBER=919876543210
 */
const WHATSAPP_PLACEHOLDER = '910000000000'

// 8144247345 with India's country code 91 -> +91 81442 47345
export const WHATSAPP_NUMBER =
  import.meta.env.VITE_WHATSAPP_NUMBER?.replace(/\D/g, '') || '918144247345'

/** False while the number above is still the untouched placeholder. */
export const isWhatsAppConfigured =
  WHATSAPP_NUMBER.length >= 8 && WHATSAPP_NUMBER !== WHATSAPP_PLACEHOLDER

/* -------------------------------------------------------------------------- */
/* The documents a registrant has to agree to                                 */
/* -------------------------------------------------------------------------- */

/**
 * The three documents the registration form's first declaration names.
 *
 * ⚠️ THE HREFS BELOW ARE PLACEHOLDERS AND WILL 404 UNTIL THE FILES EXIST.
 * Drop the PDFs into `public/legal/` with exactly these names and they start
 * working — Vite copies `public/` into `dist/` verbatim, so no build step or
 * code change is needed. Until then the checkbox is still enforceable (the
 * registrant ticks it) but the links do not lead anywhere, which is a
 * compliance problem rather than a cosmetic one: a member cannot agree to a
 * document they cannot read.
 *
 * The version string a registrant accepted is recorded on their member row as
 * `terms_version`. It lives in `lib/validate.js` as `TERMS_VERSION`, because
 * that is the module the payload is built in, and it must be bumped whenever
 * any of these three documents changes.
 */
export const LEGAL_DOCUMENTS = Object.freeze([
  { label: 'Distributor Agreement', href: '/legal/distributor-agreement.pdf' },
  { label: 'Terms & Conditions', href: '/legal/terms-and-conditions.pdf' },
  { label: 'Business Plan', href: '/legal/business-plan.pdf' },
])

export const CONTACT = {
  phone: '+91 00000 00000',
  phoneHref: 'tel:+910000000000',
  email: 'hello@yourbrand.com',
  emailHref: 'mailto:hello@yourbrand.com',
  address: 'Kasturinagar, Rayagada, Odisha',
  hours: 'Mon–Sat, 10am – 7pm',
}

export const SOCIALS = [
  { label: 'Instagram', href: 'https://instagram.com/yourbrand', icon: 'instagram' },
  { label: 'Facebook', href: 'https://facebook.com/yourbrand', icon: 'facebook' },
  { label: 'WhatsApp', href: `https://wa.me/${WHATSAPP_NUMBER}`, icon: 'whatsapp' },
]
