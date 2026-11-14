import { useEffect } from 'react'
import { useAuth } from './useAuth'

/**
 * Keep live member state fresh while a guarded route is mounted.
 *
 * The state itself lives in `AuthProvider`, because a single
 * `rpc('session_state')` answer has to be shared by the guards, the layouts and
 * every page below them. What belongs out here is the *subscription*: the
 * 30-second poll, the window-focus refetch and the `visibilitychange` refetch
 * exist only while something that needs them is on screen.
 *
 * That is why this is a hook rather than an effect inside the provider. A poll
 * started by the provider would run for every visitor on the marketing landing
 * page, once a minute, forever, for an answer nobody reads. Mounting it with the
 * guard means `/` issues no polling traffic at all.
 *
 * Called by `RequireAuth`, which is the single entry point to every guarded
 * route, so the counter it increments is accurate by construction.
 *
 * @returns {ReturnType<typeof useAuth>} The same context value, for convenience.
 */
export function useSessionState() {
  const auth = useAuth()
  const { watchSession } = auth

  useEffect(() => watchSession(), [watchSession])

  return auth
}

export default useSessionState
