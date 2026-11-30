import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { BrowserRouter } from 'react-router'
import AuthProvider from './components/AuthProvider'
import AppRoutes from './routes'
import './index.css'

/**
 * `BrowserRouter` -> `AuthProvider` -> `Routes`, wrapped around an unmodified
 * `App.jsx`.
 *
 * The nesting order is forced: `AuthProvider` calls `useNavigate`, because
 * `signOut` has to be able to send a blocked member to `/login` from anywhere,
 * and that hook only works inside a router. So the router is outermost.
 *
 * `App.jsx` is simply the element for `/`: the skip link, the header, the
 * product grid, the "why us" and team sections, and the footer.
 *
 * No `basename`: the app is served from the domain root.
 */
createRoot(document.getElementById('root')).render(
  <StrictMode>
    <BrowserRouter>
      <AuthProvider>
        <AppRoutes />
      </AuthProvider>
    </BrowserRouter>
  </StrictMode>,
)
