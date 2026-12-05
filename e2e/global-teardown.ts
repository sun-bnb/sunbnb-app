import { prisma } from './support/prisma'
import { leftovers, sweep } from './support/sweep'

// Runs once after the last test: remove everything the run created. Set E2E_KEEP=1 to keep the
// rows of a failed run for inspection (the next run's global setup sweeps them anyway).

export default async function globalTeardown(): Promise<void> {
  if (process.env.E2E_KEEP === '1') {
    console.log('[e2e] E2E_KEEP=1 — leaving e2e rows in the dev database')
  } else {
    const swept = await sweep()
    const left = await leftovers()
    console.log(`[e2e] swept ${JSON.stringify(swept)}; left: ${JSON.stringify(left)}`)
  }
  await prisma.$disconnect()
}
