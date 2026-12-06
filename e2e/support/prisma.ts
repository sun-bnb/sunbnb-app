import { PrismaClient } from '@prisma/client'
import { PrismaPg } from '@prisma/adapter-pg'
import { databaseUrl } from './env'

// PrismaClient for e2e seeding / assertions, bound to the developer's LOCAL DEV database — the
// one the dev servers use. Deliberately NOT `@repo/data` (that module binds to POSTGRES_URL and
// drags the app's server code into the test runner). `support/db.ts` `psql()` stays for raw SQL
// (backdating timestamps Prisma manages itself).
//
// The suite only ever creates rows whose ids start with `ce2e` (or guest users
// `@e2e.sunbnb.invalid`) and only ever deletes those — see support/sweep.ts.

// `E2E_TARGET=test` binds it to the shared Neon TEST database instead (support/env.ts `databaseUrl`).
export const DEV_DATABASE_URL = databaseUrl()

const globalForPrisma = globalThis as unknown as { e2ePrisma?: PrismaClient }

export const prisma: PrismaClient =
  globalForPrisma.e2ePrisma ??
  (globalForPrisma.e2ePrisma = new PrismaClient({
    adapter: new PrismaPg({ connectionString: DEV_DATABASE_URL }),
  }))
