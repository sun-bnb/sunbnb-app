import SitePage from '@/app/sites/site-page'
import ContentView from './view'
import { auth } from '@/app/auth'
import prisma from '@repo/data/PrismaCient'

export default async function ContentPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params

  // Gallery rows only travel on this tab (not in the shared site payload). Owner-scoped, like the
  // actions; SitePage itself renders the not-found / unauthenticated states.
  const session = await auth()
  const gallery = session?.user?.id
    ? await prisma.siteImage.findMany({
        where: { siteId: id, site: { userId: session.user.id } },
        orderBy: [{ position: 'asc' }, { id: 'asc' }],
        select: { id: true, url: true, width: true, height: true, position: true },
      })
    : []

  return (
    <SitePage params={{ id }} tab="content">
      <ContentView initialGallery={gallery} />
    </SitePage>
  )

}
