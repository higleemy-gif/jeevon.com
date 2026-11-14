// Setup for the `dom` project only (see vitest.config.js).
//
// Registers the jest-dom matchers the accessibility assertions need —
// toHaveAccessibleDescription, toBeInvalid, toHaveFocus.
import '@testing-library/jest-dom/vitest'

import { afterEach } from 'vitest'
import { cleanup } from '@testing-library/react'
import { installJsdomStubs } from './jsdom-stubs'

// IntersectionObserver, matchMedia and scrollIntoView — see jsdom-stubs.js for
// what each one reports and why. Installed for every file in this project
// because `Reveal` is on every public page.
installJsdomStubs()

// @testing-library/react auto-cleans when a global afterEach exists, which it does
// under `globals: true`. This is declared explicitly so the guarantee does not
// depend on that flag staying set.
afterEach(() => {
  cleanup()
})
