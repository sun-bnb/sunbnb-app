import type { Metadata } from 'next'
import Link from 'next/link'
import { getTranslations } from 'next-intl/server'
import { getBusinessEntity } from '@repo/data/business-entity'
import SiteFooter from '@/components/SiteFooter'
import { buildFaqJsonLd } from '@/app/seo/faq-jsonld'
import { serializeJsonLd } from '@/app/seo/venue-jsonld'
import { FAQ_GROUPS } from './faq-items'

export async function generateMetadata(): Promise<Metadata> {
  const t = await getTranslations('Faq')
  return {
    title: t('metaTitle'),
    description: t('metaDescription'),
    alternates: { canonical: '/faq' },
  }
}

const LINK = 'text-blue-600 underline hover:text-blue-800'

export default async function Faq() {
  const t = await getTranslations('Faq')
  const co = await getBusinessEntity()
  const values = { company: co.companyName }

  // The rendered answer and the JSON-LD answer come from the same message: rich for the page,
  // markup (tags unwrapped to their text) for the structured data, in the request locale.
  const tags = {
    policy: (chunks: React.ReactNode) => <Link href="/cancellation-policy" className={LINK}>{chunks}</Link>,
    contact: (chunks: React.ReactNode) => <Link href="/contact" className={LINK}>{chunks}</Link>,
  }
  const plainTags = { policy: (c: string) => c, contact: (c: string) => c }

  const jsonLd = buildFaqJsonLd(
    FAQ_GROUPS.flatMap((g) => g.items).map((id) => ({
      question: t(`items.${id}.q`),
      answer: t.markup(`items.${id}.a`, { ...values, ...plainTags }),
    }))
  )

  return (
    <>
      <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: serializeJsonLd(jsonLd) }} />
      <div className="max-w-3xl mx-auto px-6 pt-24 pb-6 text-sm text-gray-700 leading-relaxed">
        <h1 className="text-2xl font-bold text-gray-900 mb-1">{t('title')}</h1>
        <p className="text-gray-600 mb-8">{t('intro')}</p>

        {FAQ_GROUPS.map((group) => (
          <section key={group.id} className="mb-8" aria-labelledby={`faq-${group.id}`}>
            <h2 id={`faq-${group.id}`} className="text-base font-semibold text-gray-900 mb-2">{t(group.titleKey)}</h2>
            <div className="bg-gray-50 border border-gray-200 rounded-lg divide-y divide-gray-200">
              {group.items.map((id) => (
                <details key={id} className="group px-4 py-3">
                  <summary className="flex cursor-pointer list-none items-center justify-between gap-4 font-medium text-gray-900 [&::-webkit-details-marker]:hidden">
                    {t(`items.${id}.q`)}
                    <svg className="h-4 w-4 shrink-0 text-gray-500 transition-transform group-open:rotate-180" viewBox="0 0 20 20" fill="currentColor" aria-hidden="true">
                      <path fillRule="evenodd" d="M5.23 7.21a.75.75 0 0 1 1.06.02L10 11.17l3.71-3.94a.75.75 0 1 1 1.08 1.04l-4.25 4.5a.75.75 0 0 1-1.08 0l-4.25-4.5a.75.75 0 0 1 .02-1.06Z" clipRule="evenodd" />
                    </svg>
                  </summary>
                  <p className="mt-2 text-gray-600">{t.rich(`items.${id}.a`, { ...values, ...tags })}</p>
                </details>
              ))}
            </div>
          </section>
        ))}
      </div>
      <SiteFooter entity={co} className="max-w-3xl mx-auto px-6 pt-4 pb-16" />
    </>
  )
}
