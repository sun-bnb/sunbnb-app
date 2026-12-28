/**
 * Locale choice shared by the per-request config (i18n/request.ts) and the landing rewrite
 * (proxy.ts). Pure, so both run the same rule: the NEXT_LOCALE cookie wins, then the first
 * supported language in Accept-Language by q-value, then English.
 */
export const LOCALES = ['en', 'fi', 'es'] as const
export type Locale = (typeof LOCALES)[number]
export const DEFAULT_LOCALE: Locale = 'en'

export function isLocale(value: string | null | undefined): value is Locale {
  return !!value && (LOCALES as readonly string[]).includes(value)
}

/**
 * Parses an Accept-Language string into { language, q } entries, highest q first.
 * "en-US,en;q=0.9,fi;q=0.7" -> [{ en-US, 1 }, { en, 0.9 }, { fi, 0.7 }]
 */
export function parseAcceptLanguage(acceptLanguage: string): Array<{ language: string; q: number }> {
  if (!acceptLanguage) return []
  return acceptLanguage
    .split(',')
    .map((part) => {
      const [lang, qPart] = part.trim().split(';')
      let q = 1.0
      if (qPart && qPart.trim().startsWith('q=')) {
        const parsed = parseFloat(qPart.trim().substring(2))
        if (!isNaN(parsed)) q = parsed
      }
      return { language: lang!, q }
    })
    .sort((a, b) => b.q - a.q)
}

export function resolveLocale(cookieLocale: string | null | undefined, acceptLanguage: string | null | undefined): Locale {
  if (isLocale(cookieLocale)) return cookieLocale
  for (const { language } of parseAcceptLanguage(acceptLanguage ?? '')) {
    const shortCode = language.split('-')[0]
    if (isLocale(shortCode)) return shortCode
  }
  return DEFAULT_LOCALE
}
