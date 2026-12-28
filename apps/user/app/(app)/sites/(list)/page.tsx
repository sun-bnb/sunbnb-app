import { searchSites } from '@/service/siteService'
import { getBusinessEntity } from '@repo/data/business-entity'
import SitesView from '../view'
import type { Metadata } from 'next'

export const metadata: Metadata = {
  title: 'Beaches',
  alternates: { canonical: '/sites' },
}

async function getSites() {
  return await searchSites()
}

export default async function Sites() {

  const [{ sites, geography }, entity] = await Promise.all([getSites(), getBusinessEntity()])

  const apiKey = process.env.NEXT_PUBLIC_GOOGLE_MAPS_CLIENT_KEY
    || process.env.GOOGLE_MAPS_API_KEY as string
  
  return <SitesView sites={sites} geography={geography} apiKey={apiKey} entity={entity} />

}