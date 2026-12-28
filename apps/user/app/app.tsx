'use client'

import { useSession } from 'next-auth/react'
import { usePathname } from 'next/navigation'
import AuthenticatedApp from './authenticated-app'
import UnauthenticatedApp from './unauthenticated-app'
import { chromeForPath } from './app-chrome'

// Chosen during render (not in an effect) so the page is in the server HTML. The session is
// seeded from the server (layout -> SessionProvider), so `status` matches on first client render.
const App = ({ children }: {
  children: React.ReactNode;
}) => {

  const { status } = useSession()
  const pathname = usePathname()

  switch (chromeForPath(pathname, status)) {
    case 'bare':
      return <div>{children}</div>
    case 'unauthenticated':
      return <UnauthenticatedApp>{children}</UnauthenticatedApp>
    default:
      return <AuthenticatedApp>{children}</AuthenticatedApp>
  }

}

export default App
