import { prisma } from './prisma'
import { E2E_GUEST_EMAIL_DOMAIN, E2E_ID_PREFIX } from './ids'
import { PARTNERS } from './seed'

// Deletes everything the suite created, in FK-safe order, and nothing else:
//   - invoices issued under an e2e partner account (Invoice.reservation is SET NULL on delete,
//     so they would outlive their site),
//   - restaurants whose id starts with `ce2e` (their tabs first — RESTRICT on the table — then
//     the cascade: tables, menu items, orders, hours, table reservations),
//   - employees whose id starts with `ce2e` (they belong to the persistent partner account),
//   - sites whose id starts with `ce2e` (cascades: seats, units, reservations, orders, products,
//     rental items + bookings, site-level fees, till entries, cap entries, working hours),
//   - manage tokens whose id starts with `ce2e`,
//   - guest users `@e2e.sunbnb.invalid`,
//   - the FRESH per-test partners of the onboarding run (User + PartnerAccount + Subscription with a
//     `ce2e` id that is NOT one of the four persistent partners).
// It never deletes the persistent e2e partner rows (User / PartnerAccount / Subscription): they are
// excluded by id (`PERSISTENT_PARTNER_IDS`, `ce2e0partner0…`). Never TRUNCATE.
//
// One piece of SHARED state needs care. The guest-fee invoice is issued by the PLATFORM, a
// Spanish issuer, so each one appends a Veri*factu record to the platform's chain
// (`verifactu_chain`, keyed by the issuer NIF) inside the invoicing transaction. Deleting those
// records while the chain head still names one of them blocks every later PLATFORM invoice in
// the dev database ("Chain head … points at a record that no longer exists",
// packages/data/src/tax/es-verifactu/record.ts). So when the head of a chain is a record this
// sweep deletes, the head is rewound to the newest surviving record of that issuer (or the chain
// row is removed when e2e wrote the only records). Heads the suite did not advance are untouched.
// The invoice hash chain / series counters (`invoice_chain`, `invoice_series`) are NOT rewound:
// e2e leaves gaps in the dev PLATFORM numbering (accepted in the track).

export interface SweepCounts {
  invoices: number
  sites: number
  restaurants: number
  tokens: number
  guests: number
  partners: number
}

const PERSISTENT_PARTNER_IDS = Object.values(PARTNERS).map((p) => p.userId)

/** Fresh onboarding-run partners: `ce2e…` ids that are not a persistent rail partner. */
const freshPartnerWhere = { startsWith: E2E_ID_PREFIX, notIn: PERSISTENT_PARTNER_IDS }

export async function sweep(): Promise<SweepCounts> {
  const partners = await prisma.partnerAccount.findMany({
    where: { userId: { startsWith: E2E_ID_PREFIX } },
    select: { userId: true },
  })
  const accountIds = partners.map((p) => p.userId)

  // verifactu_record → Invoice is RESTRICT, so the records go first (see the header note).
  const invoices = await prisma.$transaction(async (tx) => {
    const doomed = await tx.verifactuRecord.findMany({
      where: { invoice: { accountId: { in: accountIds } } },
      select: { id: true, issuerNif: true },
    })
    const doomedIds = new Set(doomed.map((r) => r.id))
    await tx.verifactuRecord.deleteMany({ where: { id: { in: [...doomedIds] } } })
    for (const issuerNif of new Set(doomed.map((r) => r.issuerNif))) {
      const chain = await tx.verifactuChain.findUnique({ where: { issuerNif } })
      if (!chain?.lastRecordId || !doomedIds.has(chain.lastRecordId)) continue
      const survivor = await tx.verifactuRecord.findFirst({
        where: { issuerNif },
        orderBy: { chainSeq: 'desc' },
        select: { id: true, huella: true, chainSeq: true },
      })
      if (survivor) {
        await tx.verifactuChain.update({
          where: { issuerNif },
          data: { lastRecordId: survivor.id, lastHuella: survivor.huella, lastChainSeq: survivor.chainSeq },
        })
      } else {
        await tx.verifactuChain.delete({ where: { issuerNif } })
      }
    }
    return tx.invoice.deleteMany({ where: { accountId: { in: accountIds } } })
  })

  // Restaurants: `table_tab.table_id → restaurant_table` is RESTRICT, so the tabs go before the
  // restaurant's cascade reaches its tables (`Order.tabId` is SET NULL; the orders, menu items,
  // tables, hours and table reservations then cascade from the restaurant). `Site.restaurantId`
  // and `Restaurant.siteId` are plain columns, so sites and restaurants delete independently.
  // Payment attempts (track 036 ledger) have no FK to their payable, so nothing cascades to them.
  await prisma.paymentAttempt.deleteMany({
    where: {
      OR: [
        { siteId: { startsWith: E2E_ID_PREFIX } },
        { restaurantId: { startsWith: E2E_ID_PREFIX } },
        { entityId: { startsWith: E2E_ID_PREFIX } },
      ],
    },
  })
  await prisma.tableTab.deleteMany({ where: { restaurantId: { startsWith: E2E_ID_PREFIX } } })
  const restaurants = await prisma.restaurant.deleteMany({ where: { id: { startsWith: E2E_ID_PREFIX } } })
  // Employees hang off the PERSISTENT partner account (cascade from PartnerAccount only), so the
  // e2e ones are deleted by id; their till entries / bookings keep a NULL employee (SET NULL)
  // until the site cascade removes them.
  await prisma.employee.deleteMany({ where: { id: { startsWith: E2E_ID_PREFIX } } })

  // Cascades from the site: seats, units, reservations, orders (+ items), products, rental
  // items and bookings, till entries, site-level fees, linked table tabs.
  const sites = await prisma.site.deleteMany({ where: { id: { startsWith: E2E_ID_PREFIX } } })
  const tokens = await prisma.securityToken.deleteMany({ where: { id: { startsWith: E2E_ID_PREFIX } } })
  const guests = await prisma.user.deleteMany({
    where: { email: { endsWith: `@${E2E_GUEST_EMAIL_DOMAIN}` }, partnerAccount: null },
  })

  // Fresh onboarding partners last: their sites are gone by now. Subscription / PartnerAccount are
  // keyed on the user id; the user delete cascades whatever else hangs off it.
  await prisma.subscription.deleteMany({ where: { partnerAccountId: freshPartnerWhere } })
  await prisma.partnerAccount.deleteMany({ where: { userId: freshPartnerWhere } })
  const freshPartners = await prisma.user.deleteMany({ where: { id: freshPartnerWhere } })

  return {
    partners: freshPartners.count,
    invoices: invoices.count,
    sites: sites.count,
    restaurants: restaurants.count,
    tokens: tokens.count,
    guests: guests.count,
  }
}

/** What a sweep would still find — the "no leftovers" check. */
export async function leftovers(): Promise<{ sites: number; restaurants: number; guests: number; partners: number }> {
  const [sites, restaurants, guests, partners] = await Promise.all([
    prisma.site.count({ where: { id: { startsWith: E2E_ID_PREFIX } } }),
    prisma.restaurant.count({ where: { id: { startsWith: E2E_ID_PREFIX } } }),
    prisma.user.count({ where: { email: { endsWith: `@${E2E_GUEST_EMAIL_DOMAIN}` } } }),
    prisma.user.count({ where: { id: freshPartnerWhere } }),
  ])
  return { sites, restaurants, guests, partners }
}
