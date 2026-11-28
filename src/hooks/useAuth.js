import { useCallback, useContext } from 'react'
import { AuthContext } from '../components/AuthProvider'
import { isSessionFatal } from '../lib/errors'

/**
 * Read the auth context.
 *
 * Throws rather than returning a default when there is no provider above, because
 * the silent alternative is a component that renders as though nobody is signed
 * in — which looks like a logged-out bug and sends a developer hunting through
 * the guards instead of the component tree.
 *
 * @returns {{
 *   phase: 'restoring' | 'ready',
 *   session: object|null,
 *   user: object|null,
 *   member: { memberCode: string, status: string, kycStatus: string }|null,
 *   isAdmin: boolean,
 *   refresh: () => Promise<void>,
 *   requestOtp: (
 *     phone: string,
 *     options?: { shouldCreateUser?: boolean, data?: Record<string, string> },
 *   ) => Promise<{ error: object|null }>,
 *   verifyOtp: (phone: string, token: string) => Promise<{ error: object|null }>,
 *   signOut: (reason?: string, options?: { redirect?: boolean }) => Promise<void>,
 *   watchSession: () => () => void,
 * }}
 */
export function useAuth() {
  const value = useContext(AuthContext)

  if (!value) {
    throw new Error('useAuth must be used inside <AuthProvider>. Check src/main.jsx.')
  }

  return value
}

/**
 * The one handler for a session-fatal error, wherever it is raised.
 *
 * `JV004` means the account was blocked; `PGRST301` means the token is gone.
 * Either can arrive from any call in any component, and the right response is
 * always the same — end the session and send the member to `/login` with a
 * message. One function, so there is one place for it to be wrong.
 *
 * Returns `true` when it took ownership of the error, so a call site reads:
 *
 *   if (onJvError(error)) return
 *   setSubmitError(messageFor(error))
 *
 * and a blocked member never sees a form-scoped panel they are about to be
 * navigated away from.
 *
 * @returns {(error: unknown) => boolean}
 */
export function useOnJvError() {
  const { signOut } = useAuth()

  return useCallback(
    (error) => {
      if (!isSessionFatal(error)) return false

      signOut(error?.code === 'JV004' ? 'blocked' : 'expired')
      return true
    },
    [signOut],
  )
}

export default useAuth
