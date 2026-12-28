'use client'

import { SessionProvider } from 'next-auth/react'
import type { Session } from 'next-auth'
import { ReactNode } from 'react'

// `session` comes from the server `auth()` so `useSession()` is already resolved on the server
// render and first client render (no 'loading' flash). It is the same object /api/auth/session
// returns, so nothing extra reaches the client. `null` = known signed-out.
export default function NextAuthProvider({
  children,
  session,
}: {
  children: ReactNode
  session?: Session | null
}) {
  return <SessionProvider session={session}>{children}</SessionProvider>
}
