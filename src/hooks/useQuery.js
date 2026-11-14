import { useCallback, useEffect, useRef, useState } from 'react'
import { messageFor, isSessionFatal } from '../lib/errors'
import { useAuth } from './useAuth'

/**
 * Read-on-mount, with the three states a read actually has.
 *
 * Deliberately not a cache and deliberately not a library. Phase 1 has no
 * cross-page data sharing to speak of — each screen reads what it displays —
 * and the one thing a cache would buy us is the one thing the revocation design
 * forbids: a `status: 'active'` that outlives a block. `AuthProvider` already
 * owns the only state that must be live, and it polls for it.
 *
 * Three things in here are load-bearing.
 *
 * **A session-fatal error signs the member out instead of rendering.** `JV004`
 * and `PGRST301` mean the session is over; putting "your account is blocked"
 * into an error panel on a page full of their data would be the wrong answer to
 * the right diagnosis.
 *
 * **Late answers are dropped.** The `settled` generation counter means a reload
 * triggered while a previous read is still in flight cannot have its result
 * overwritten by the slower, older request — the classic out-of-order resolve
 * that shows page 1's rows under page 2's heading.
 *
 * **`loading` starts true.** A first render with `loading: false` and `data:
 * null` is indistinguishable from a successful empty read, so every list would
 * flash "nothing here" before its rows arrive.
 *
 * @param {() => Promise<unknown>} read  Must be stable — wrap it in `useCallback`.
 * @param {object} [options]
 * @param {boolean} [options.enabled=true]  When false, nothing is read and
 *                                          `loading` settles to false.
 * @returns {{ data, error, loading, reload, setData }}
 */
export function useQuery(read, { enabled = true } = {}) {
  const { signOut } = useAuth()

  const [data, setData] = useState(null)
  const [error, setError] = useState(null)
  const [loading, setLoading] = useState(enabled)

  // Bumped by `reload`, and compared on resolve so a stale answer is discarded.
  const generation = useRef(0)
  const mounted = useRef(true)

  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [])

  const run = useCallback(async () => {
    if (!enabled) {
      setLoading(false)
      return
    }

    const mine = ++generation.current

    setLoading(true)
    setError(null)

    try {
      const result = await read()
      if (!mounted.current || mine !== generation.current) return
      setData(result)
    } catch (caught) {
      if (!mounted.current || mine !== generation.current) return

      if (isSessionFatal(caught)) {
        signOut(caught.code === 'JV004' ? 'blocked' : 'expired')
        return
      }

      console.error('[Jeevon] Read failed:', caught)
      setError(messageFor(caught))
    } finally {
      if (mounted.current && mine === generation.current) setLoading(false)
    }
  }, [read, enabled, signOut])

  useEffect(() => {
    run()
  }, [run])

  return { data, error, loading, reload: run, setData }
}

/**
 * The mutation counterpart: one in-flight flag, one error, one success.
 *
 * Separate from `useQuery` because a write has an outcome a read does not — a
 * sentence to put in the `aria-live` region — and because a write must never run
 * on mount. The returned `run` resolves to `{ ok, data }` so a caller can
 * branch without a second try/catch.
 *
 * @returns {{ run, pending, error, success, reset }}
 */
export function useMutation(write) {
  const { signOut } = useAuth()

  const [pending, setPending] = useState(false)
  const [error, setError] = useState(null)
  const [success, setSuccess] = useState(null)

  const reset = useCallback(() => {
    setError(null)
    setSuccess(null)
  }, [])

  const run = useCallback(
    async (...args) => {
      setPending(true)
      setError(null)
      setSuccess(null)

      try {
        const data = await write(...args)
        setSuccess(data ?? true)
        return { ok: true, data }
      } catch (caught) {
        if (isSessionFatal(caught)) {
          signOut(caught.code === 'JV004' ? 'blocked' : 'expired')
          return { ok: false, data: null }
        }

        console.error('[Jeevon] Write failed:', caught)
        setError(messageFor(caught))
        return { ok: false, data: null }
      } finally {
        setPending(false)
      }
    },
    [write, signOut],
  )

  return { run, pending, error, success, reset }
}

export default useQuery
