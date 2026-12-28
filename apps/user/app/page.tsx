import { getBusinessEntity } from '@repo/data/business-entity'
import HomeView from './view'
import { getSiteUrl } from '@/app/seo/site-url'
import { buildHomeJsonLd, serializeJsonLd } from '@/app/seo/venue-jsonld'

export default async function HomePage() {
  const entity = await getBusinessEntity()
  return (
    <>
      {buildHomeJsonLd(getSiteUrl()).map((entry, i) => (
        <script key={i} type="application/ld+json" dangerouslySetInnerHTML={{ __html: serializeJsonLd(entry) }} />
      ))}
      <HomeView businessEntity={entity} />
    </>
  )
}
