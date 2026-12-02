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

/* -------------------------------------------------------------------------- */
/* Registration                                                               */
/* -------------------------------------------------------------------------- */

/**
 * The Indian states and union territories, for the registration form's State
 * dropdown.
 *
 * A dropdown rather than a free-text box because `state` is the field a payout
 * report groups by, and free text produces "Odisha", "odisha", "ODISHA",
 * "Orissa" and "Odhisa" as five different states. The database column stays
 * plain `text` with no CHECK — a list that lives in the UI can be corrected
 * without a migration, and a state that is missing from it is a bug worth
 * fixing in one place rather than a row the database refused to store.
 *
 * Alphabetical, states then union territories, as the Government of India lists
 * them.
 */
export const INDIAN_STATES = Object.freeze([
  'Andhra Pradesh',
  'Arunachal Pradesh',
  'Assam',
  'Bihar',
  'Chhattisgarh',
  'Goa',
  'Gujarat',
  'Haryana',
  'Himachal Pradesh',
  'Jharkhand',
  'Karnataka',
  'Kerala',
  'Madhya Pradesh',
  'Maharashtra',
  'Manipur',
  'Meghalaya',
  'Mizoram',
  'Nagaland',
  'Odisha',
  'Punjab',
  'Rajasthan',
  'Sikkim',
  'Tamil Nadu',
  'Telangana',
  'Tripura',
  'Uttar Pradesh',
  'Uttarakhand',
  'West Bengal',
  'Andaman and Nicobar Islands',
  'Chandigarh',
  'Dadra and Nagar Haveli and Daman and Diu',
  'Delhi',
  'Jammu and Kashmir',
  'Ladakh',
  'Lakshadweep',
  'Puducherry',
])

/**
 * Which version of the terms the registration declarations refer to.
 *
 * Sent with the registration payload and stored in `members.terms_version`, so
 * a member's acceptance records WHAT they accepted and not merely that they
 * ticked a box. Bump it whenever the Distributor Agreement, the Terms and
 * Conditions or the Business Plan changes; old rows keep the version they
 * agreed to.
 */
export const TERMS_VERSION = '2026-12-03'
