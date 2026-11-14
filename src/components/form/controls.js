/**
 * The one input style, shared by every form in the application.
 *
 * Lifted verbatim out of `OrderForm.jsx`, where it was the only place it existed.
 * Every `<input>`, `<select>` and `<textarea>` in the app composes this with its
 * own border state:
 *
 *   className={`${CONTROL_CLASSES} ${
 *     error ? 'border-blush-300' : 'border-sand hover:border-sage-300'
 *   }`}
 *
 * The border is left out of the constant on purpose — `border` without a colour
 * is here, the colour is at the call site — because the error colour is the one
 * part that changes per render, and splitting it that way keeps the shared
 * string free of conditionals.
 *
 * Drawn entirely from the `@theme` tokens already in `src/index.css`: no new
 * colour, no new radius, no new focus treatment.
 */
export const CONTROL_CLASSES =
  'w-full rounded-2xl border bg-ivory px-4 py-3 text-base text-ink placeholder:text-muted/70 transition-colors duration-200 focus:outline-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-sage-600'

/**
 * The border half of the pair, so a call site cannot get the two states' colours
 * the wrong way round.
 *
 * @param {unknown} error Truthy when the field is invalid.
 * @returns {string}
 */
export function borderClasses(error) {
  return error ? 'border-blush-300' : 'border-sand hover:border-sage-300'
}

/**
 * The inline chevron a `<select>` needs to match the inputs across browsers.
 *
 * A data URI rather than an icon component because it is a CSS background, and
 * the stroke colour is `--color-muted` (#7c8377) spelt out because a background
 * image cannot read `currentColor`.
 */
export const SELECT_CHEVRON_STYLE = Object.freeze({
  backgroundImage:
    "url(\"data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='%237c8377' stroke-width='2' stroke-linecap='round'%3E%3Cpath d='m6 9 6 6 6-6'/%3E%3C/svg%3E\")",
})

/** The extra classes a `<select>` adds on top of `CONTROL_CLASSES`. */
export const SELECT_CLASSES =
  'appearance-none bg-[length:1.1rem] bg-[right_1rem_center] bg-no-repeat pr-11'
