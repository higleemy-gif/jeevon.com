/**
 * Display helpers for a person's name: the avatar's initials and the short
 * label beside it.
 *
 * Pure module: no I/O, no React.
 */

/** The name split into words, ignoring stray whitespace. */
function words(fullName) {
  return String(fullName ?? '')
    .trim()
    .split(/\s+/)
    .filter(Boolean)
}

/** The first character of a word, safe for characters outside the BMP. */
function firstCharacter(word) {
  return Array.from(word)[0] ?? ''
}

/**
 * Up to two initials: the first and last words, so a middle name does not take
 * the second letter. "Rakesh Kumar Mohapatra" -> "RM", "Rakesh" -> "R".
 *
 * @param {string|null|undefined} fullName
 * @returns {string|null}  Null when there is no name to take initials from.
 */
export function initialsOf(fullName) {
  const parts = words(fullName)
  if (parts.length === 0) return null

  const first = firstCharacter(parts[0])
  const last = parts.length > 1 ? firstCharacter(parts[parts.length - 1]) : ''
  return `${first}${last}`.toLocaleUpperCase('en-IN')
}

/**
 * The first word of the name, for the label beside the avatar.
 *
 * @param {string|null|undefined} fullName
 * @returns {string|null}
 */
export function firstNameOf(fullName) {
  return words(fullName)[0] ?? null
}
