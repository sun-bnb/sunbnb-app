import type { Metadata } from 'next'
import Link from 'next/link'
import { getTranslations } from 'next-intl/server'
import { getBusinessEntity } from '@repo/data/business-entity'
import SiteFooter from '@/components/SiteFooter'

export async function generateMetadata(): Promise<Metadata> {
  const t = await getTranslations('Contact')
  return {
    title: t('title'),
    description: t('metaDescription'),
    alternates: { canonical: '/contact' },
  }
}

const LINK = 'text-blue-600 underline hover:text-blue-800'

/**
 * Only details that already exist in the platform's business entity (`Settings`, the same source
 * the legal pages read via `getBusinessEntity`). Nothing here is invented; blank fields are omitted.
 */
export default async function Contact() {
  const t = await getTranslations('Contact')
  const co = await getBusinessEntity()

  return (
    <>
      <div className="max-w-3xl mx-auto px-6 pt-24 pb-6 text-sm text-gray-700 leading-relaxed">
        <h1 className="text-2xl font-bold text-gray-900 mb-1">{t('title')}</h1>
        <p className="text-gray-600 mb-8">{t('intro')}</p>

        <section className="mb-8">
          <h2 className="text-base font-semibold text-gray-900 mb-2">{t('guestsHeading')}</h2>
          <div className="bg-gray-50 border border-gray-200 rounded-lg p-4">
            <ul className="space-y-1 text-gray-600">
              {co.contactEmail && (
                <li>
                  <strong>{t('emailLabel')}:</strong>{' '}
                  <a href={`mailto:${co.contactEmail}`} className={LINK}>{co.contactEmail}</a>
                </li>
              )}
              {co.contactPhone && <li><strong>{t('phoneLabel')}:</strong> {co.contactPhone}</li>}
            </ul>
            <p className="mt-3 text-xs text-gray-500">{t('guestsNote')}</p>
          </div>
          <p className="mt-3">
            {t.rich('faqPrompt', { faq: (chunks) => <Link href="/faq" className={LINK}>{chunks}</Link> })}
          </p>
          <p className="mt-2 text-gray-600">{t('onSiteNote')}</p>
        </section>

        <section className="mb-8">
          <h2 className="text-base font-semibold text-gray-900 mb-2">{t('venuesHeading')}</h2>
          <p>
            {t('venuesText')}{' '}
            <a href="https://partner.sunbnb.app" className={LINK}>{t('venuesLink')}</a>
          </p>
        </section>

        <section className="mb-8">
          <h2 className="text-base font-semibold text-gray-900 mb-2">{t('companyHeading')}</h2>
          <p>{t('companyIntro', { company: co.companyName })}</p>
          <ul className="mt-2 space-y-1 text-gray-600">
            <li><strong>{co.companyName}</strong></li>
            {co.businessId && <li>{t('businessId')}: {co.businessId}</li>}
            {co.vatId && <li>{t('vatId')}: {co.vatId}</li>}
            {co.companyAddress && <li>{t('address')}: {co.companyAddress}</li>}
          </ul>
        </section>
      </div>
      <SiteFooter entity={co} className="max-w-3xl mx-auto px-6 pt-4 pb-16" />
    </>
  )
}
