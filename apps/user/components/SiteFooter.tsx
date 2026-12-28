import type { ReactNode } from 'react'
import { useTranslations } from 'next-intl'

export interface FooterEntity {
  companyName: string
  companyAddress: string | null
  businessId: string | null
}

/**
 * The shared site footer: FAQ / contact / legal links + copyright line. Used by the home page
 * (dark, on the dusk section), the standard venue page, /sites, /faq, /contact and the legal pages (light). Server- and
 * client-safe. The company identity line shows only when `entity` is passed.
 */
export default function SiteFooter({
  tone = 'light',
  entity,
  logo,
  className = '',
}: {
  tone?: 'light' | 'dark'
  entity?: FooterEntity
  logo?: ReactNode
  /** Outer spacing (padding / margin) — owned by the host page. */
  className?: string
}) {
  const t = useTranslations('Footer')
  const dark = tone === 'dark'
  const link = dark ? 'hover:text-white' : 'hover:text-gray-900 underline-offset-2 hover:underline'
  return (
    <footer className={className}>
      <div className={`flex flex-col gap-5 border-t pt-8 sm:flex-row sm:items-center sm:justify-between ${dark ? 'border-[rgba(253,246,230,0.14)]' : 'border-gray-200'}`}>
        {logo ?? <span className={`text-sm font-semibold ${dark ? 'text-[#fdf6e6]' : 'text-gray-700'}`}>Sunbnb</span>}
        <nav aria-label="Sunbnb" className={`flex flex-wrap gap-x-6 gap-y-2 text-[13px] ${dark ? 'text-[#b9c6cc]' : 'text-gray-600'}`}>
          <a href="/faq" className={link}>{t('faq')}</a>
          <a href="/contact" className={link}>{t('contact')}</a>
          <a href="/tos" className={link}>{t('terms')}</a>
          <a href="/privacy" className={link}>{t('privacy')}</a>
          <a href="/cancellation-policy" className={link}>{t('cancellation')}</a>
          <a href="https://partner.sunbnb.app" className={link}>{t('partners')}</a>
        </nav>
      </div>
      <p className={`mt-6 text-[12px] leading-relaxed ${dark ? 'text-[#8d9ca3]' : 'text-gray-500'}`}>
        © {new Date().getFullYear()} Sunbnb
        {entity ? ` · ${t('operatedBy')} ${entity.companyName}` : ''}
        {entity?.businessId ? ` · ${t('businessId')} ${entity.businessId}` : ''}
        {entity?.companyAddress ? ` · ${entity.companyAddress}` : ''}
      </p>
    </footer>
  )
}
