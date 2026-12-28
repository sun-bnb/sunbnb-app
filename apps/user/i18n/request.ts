import { getRequestConfig } from 'next-intl/server'
import { headers, cookies } from 'next/headers'
import { isLocale, resolveLocale } from './resolve-locale'

export { parseAcceptLanguage } from './resolve-locale'

export default getRequestConfig(async ({ requestLocale }) => {
  // A locale set with setRequestLocale() (the static landing page) is used as is, and the
  // request is NOT read: touching cookies()/headers() here would make that page dynamic.
  const requested = await requestLocale
  let locale: string
  if (isLocale(requested)) {
    locale = requested
  } else {
    const cookieStore = await cookies()
    const headersList = await headers()
    locale = resolveLocale(cookieStore.get('NEXT_LOCALE')?.value, headersList.get('accept-language'))
  }

  return {
    locale,
    messages: (await import(`../messages/${locale}.json`)).default
  }
})
