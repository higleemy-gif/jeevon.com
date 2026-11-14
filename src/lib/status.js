/**
 * Status colours and the E-PIN code mask, fixed once.
 *
 * The design states this as a restraint rather than a suggestion: the status
 * colours are chosen in one small map rather than per component, so a `blocked`
 * member is the same colour on the member list as in the tree as on the detail
 * view. Picking them at each call site is how a palette becomes six palettes.
 *
 * Every class below is drawn from the `@theme` tokens already in
 * `src/index.css`. No new colour, no new radius, no new shadow:
 *
 *   active   -> sage-600 on sage-50      (R18.3 asks for green; sage is the green)
 *   inactive -> blush-400 on blush-50
 *   blocked  -> blush-500 on blush-50
 *   vacant   -> muted on ivory with a dashed sand border
 *
 * Pure module: no React, no I/O.
 */

/** Member status -> badge classes. */
export const MEMBER_STATUS_STYLES = Object.freeze({
  active: 'border-sage-200 bg-sage-50 text-sage-700',
  inactive: 'border-blush-200 bg-blush-50 text-blush-500',
  blocked: 'border-blush-300 bg-blush-50 text-blush-500',
})

/** Member status -> the word shown to a member. */
export const MEMBER_STATUS_LABELS = Object.freeze({
  active: 'Active',
  inactive: 'Pending activation',
  blocked: 'Blocked',
})

/** E-PIN status -> badge classes. A usable PIN is the only green one. */
export const PIN_STATUS_STYLES = Object.freeze({
  unused: 'border-sage-200 bg-sage-50 text-sage-700',
  used: 'border-sand bg-cream text-ink-soft',
  blocked: 'border-blush-300 bg-blush-50 text-blush-500',
  expired: 'border-sand bg-cream text-muted',
})

/** E-PIN status -> the word shown to a member. */
export const PIN_STATUS_LABELS = Object.freeze({
  unused: 'Unused',
  used: 'Used',
  blocked: 'Blocked',
  expired: 'Expired',
})

/** PIN request status -> badge classes. */
export const REQUEST_STATUS_STYLES = Object.freeze({
  pending: 'border-sand bg-cream text-ink-soft',
  approved: 'border-sage-200 bg-sage-50 text-sage-700',
  rejected: 'border-blush-200 bg-blush-50 text-blush-500',
})

/** KYC status -> badge classes. */
export const KYC_STATUS_STYLES = Object.freeze({
  pending: 'border-sand bg-cream text-ink-soft',
  submitted: 'border-blush-200 bg-blush-50 text-blush-500',
  verified: 'border-sage-200 bg-sage-50 text-sage-700',
})

/** The fallback for a status no map knows, so a badge never renders unstyled. */
export const UNKNOWN_STATUS_STYLE = 'border-sand bg-cream text-ink-soft'

/**
 * Look a status up without having to guard every call site.
 *
 * @param {Readonly<Record<string, string>>} map
 * @param {unknown} status
 * @returns {string}
 */
export function styleFor(map, status) {
  return map[String(status)] ?? UNKNOWN_STATUS_STYLE
}

/**
 * Mask an E-PIN code down to its last four digits (R9.3).
 *
 * The code is the bearer token for ₹2,999 of product: anyone who reads it off a
 * shoulder-surfed screen can be given it by its owner, so the wallet shows the
 * last four by default and reveals the rest only when the member asks, per
 * E-PIN. Four digits is enough to tell two PINs apart in a list, which is the
 * only thing the masked form has to do.
 *
 * @param {unknown} pinCode A ten-digit code.
 * @returns {string}        e.g. `••••••6537`.
 */
export function maskPinCode(pinCode) {
  const code = pinCode == null ? '' : String(pinCode)
  if (code.length <= 4) return code

  return `${'•'.repeat(code.length - 4)}${code.slice(-4)}`
}

/** The leg a member occupies, or asked for, as a word. */
export function legLabel(leg) {
  if (leg === 'left') return 'Left'
  if (leg === 'right') return 'Right'
  return '—'
}
