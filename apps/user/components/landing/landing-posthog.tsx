'use client'

import { useSession } from 'next-auth/react'
import { PostHogAnalytics } from '@repo/ui/posthog'

/**
 * PostHog for the static landing shell. The app shell decides this on the server from the
 * session; here the session only exists in the browser, so wait for it: starting PostHog
 * before it resolves would record a sudo impersonation session under the user's identity.
 */
export default function LandingPostHog() {
  const { data: session, status } = useSession()
  if (status === 'loading') return null
  if ((session?.user as { impersonating?: boolean } | undefined)?.impersonating) return null
  return (
    <PostHogAnalytics
      apiKey={process.env.NEXT_PUBLIC_POSTHOG_KEY}
      app="user"
      environment={process.env.NEXT_PUBLIC_APP_ENV}
      userId={session?.user?.id}
    />
  )
}
