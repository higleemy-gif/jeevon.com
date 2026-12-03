/**
 * Copy text to the clipboard.
 *
 * `navigator.clipboard` first. It is missing on an insecure origin and can be
 * refused by a permissions policy, so a hidden `<textarea>` with
 * `execCommand('copy')` is the fallback. Focus is put back where it was,
 * because selecting the textarea moves it.
 *
 * @param {string|null|undefined} text
 * @returns {Promise<boolean>}  True when the text reached the clipboard.
 */
export async function copyText(text) {
  if (!text) return false

  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text)
      return true
    }
  } catch {
    // Fall through to the legacy path.
  }

  const previouslyFocused = document.activeElement
  const area = document.createElement('textarea')

  try {
    area.value = text
    area.setAttribute('readonly', '')
    area.style.position = 'fixed'
    area.style.top = '0'
    area.style.opacity = '0'
    document.body.append(area)
    area.select()
    return Boolean(document.execCommand?.('copy'))
  } catch {
    return false
  } finally {
    area.remove()
    if (previouslyFocused && typeof previouslyFocused.focus === 'function') {
      previouslyFocused.focus()
    }
  }
}
