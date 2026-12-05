import DashboardView from './view'
import { auth } from '@/app/auth'
import { getDashboardData } from './data'

export default async function DashboardPage() {
  const session = await auth()
  if (!session?.user) return null

  const dashboardData = await getDashboardData(session.user.id)

  return <DashboardView data={dashboardData} />
}
