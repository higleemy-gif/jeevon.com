/**
 * Move focus to the first field with an error, so keyboard users land on it.
 *
 * Lifted out of `OrderForm.jsx`, where the field order was hard-coded to
 * `Object.keys(EMPTY_FORM)`. It is a parameter now because the registration form
 * has twenty-three fields and the order is behaviour, not documentation: after a
 * failed submit, focus must land on the *topmost* invalid field, which is the
 * first one a visitor would reach reading down the page. `Object.keys` on an
 * errors object would give whatever order the validator happened to assign, and
 * send focus to the middle of the form.
 *
 * Takes the form element rather than a ref so it is a plain function with no
 * React dependency, and queries by `[name=...]` rather than by id because the
 * ids are `useId`-prefixed and the names are not.
 *
 * @param {HTMLElement|null|undefined} form    The `<form>` to search within.
 * @param {Record<string, unknown>} errors     field -> message, as the
 *                                             validators return it.
 * @param {readonly string[]} fieldOrder       Field names in DOM order.
 * @returns {string|null}                      The field focused, or `null` when
 *                                             there was nothing to focus.
 */
export function focusFirstError(form, errors, fieldOrder) {
  if (!form || !errors || !fieldOrder) return null

  const firstKey = fieldOrder.find((key) => errors[key])
  if (!firstKey) return null

  // A radio group has several controls with the same name; `querySelector`
  // returns the first, which is the one a visitor tabs into. Nothing to special
  // case. A missing control — a field validated but not rendered — focuses
  // nothing rather than throwing, and still reports which field was at fault so
  // a caller can scroll to it.
  form.querySelector(`[name="${firstKey}"]`)?.focus()

  return firstKey
}

export default focusFirstError
