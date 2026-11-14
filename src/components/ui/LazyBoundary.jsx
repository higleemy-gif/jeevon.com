import { Component } from 'react'

import { ErrorPanel } from '../form/StatusRegion'
import { Button } from './Panel'

/**
 * Error boundary for a `React.lazy` chunk, with retry.
 *
 * `Suspense` handles a pending `import()` and nothing else: a *rejected*
 * import throws on render, which only an error boundary can catch. There is no
 * other error boundary in this codebase, so this is deliberately narrow — it
 * exists for the one failure R8.7 names, a chart chunk that did not arrive.
 *
 * ## Why `onRetry` rather than a function child
 *
 * Retrying is not just "render the children again". `React.lazy` caches its
 * outcome: once the factory's promise rejects, the lazy component stores the
 * rejection and re-throws it on every subsequent render, forever. Clearing the
 * boundary's error state alone would therefore flash the chart and fail again
 * on the same cached rejection.
 *
 * A working retry needs a *new* lazy component, and only the host can make one,
 * because `useMemo(() => lazy(…), [attempt])` is a hook and hooks cannot run
 * inside a child function that this class component calls during its own
 * render. So the counter lives next to the `lazy()` it rebuilds, and this
 * boundary exposes an event instead of a value. The host uses the same counter
 * as this boundary's `key`, which remounts it with clean state:
 *
 * ```jsx
 * const [attempt, setAttempt] = useState(0)
 * const TreeChart = useMemo(() => lazy(() => import('./TreeChart')), [attempt])
 * // …
 * <LazyBoundary key={attempt} message="The tree could not be loaded."
 *               onRetry={() => setAttempt((n) => n + 1)}>
 *   <Suspense fallback={…}><TreeChart data={tree} onSelect={setSelected} /></Suspense>
 * </LazyBoundary>
 * ```
 *
 * The boundary also clears its own error state on Retry, so it behaves
 * correctly on its own if a caller omits the `key`.
 *
 * Placement is the whole of "keep the remaining controls usable": wrap the
 * `<Suspense>` *inside* the panel, below the depth selector and Refresh, and
 * nothing outside the chart is unmounted when the chunk fails.
 *
 * @param {object} props
 * @param {string} [props.message]    What failed to load.
 * @param {() => void} [props.onRetry] Bump the counter the host keys its
 *                                     `lazy()` and this boundary on.
 * @param {string} [props.retryLabel='Retry']
 * @param {string} [props.className='']  Classes for the error panel.
 * @param {React.ReactNode} props.children
 */
export default class LazyBoundary extends Component {
  state = { error: null }

  /**
   * Switching to the fallback is done here rather than in `componentDidCatch`,
   * because this runs during the same render pass that threw — the broken
   * subtree is never committed and no effect in it ever fires.
   */
  static getDerivedStateFromError(error) {
    return { error }
  }

  /**
   * And the logging is done here, because `getDerivedStateFromError` is called
   * during render, where a side effect does not belong. A boundary that renders
   * "could not be loaded" and keeps the real reason to itself makes the next
   * person debug the message instead of the fault.
   */
  componentDidCatch(error, info) {
    console.error('[Jeevon] A lazily loaded component failed:', error, info?.componentStack)
  }

  handleRetry = () => {
    this.setState({ error: null })
    this.props.onRetry?.()
  }

  render() {
    const {
      message = 'This part of the page could not be loaded.',
      retryLabel = 'Retry',
      className = '',
      children,
    } = this.props

    if (!this.state.error) return children

    // `ErrorPanel` already carries `role="alert"`, the blush palette and the
    // icon every other failure in the app is announced with, so a chunk that
    // did not arrive looks like any other error rather than like a crash. The
    // `ghost` button is phrasing content, so it sits inside the panel's
    // sentence legitimately and reads as part of it.
    return (
      <ErrorPanel className={className}>
        {message}{' '}
        <Button variant="ghost" onClick={this.handleRetry}>
          {retryLabel}
        </Button>
      </ErrorPanel>
    )
  }
}
