import { prisma } from './prisma'
import { E2E_ID_PREFIX, e2eGuestEmailWhere } from './ids'
import { PARTNERS } from './seed'
import { isRemote } from './env'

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

// CONSERVATIVE mode (E2E_TARGET=test, or E2E_SWEEP=conservative to exercise it on the local DB):
// the shared Neon TEST database also serves the `main` preview and manual testing, and its
// PLATFORM invoice numbering and Veri*factu chains are real, shared state. So the sweep
//   - never deletes an invoice, a verifactu record or an invoice series row, never rewinds a chain
//     head (e2e invoices stay under the persistent e2e partners, which are `isTestAccount`),
//   - never deletes a site / restaurant that an invoice points at (`Invoice.reservationId` /
//     `orderId` / `tableReservationId` / `tableTabId` are SET NULL on delete, which would orphan the
//     invoice) or whose payment ref an invoice carries (rentals link by ref only) — such a site and
//     its restaurant are RETIRED instead (`Site.status = 'inactive'`, `Restaurant.publicOnStandaloneApp = false`) and keep all their rows,
//   - deletes every other `ce2e` site / restaurant (no invoice can be reached from them),
//     manage tokens, payment attempts of the doomed rows, guests that own nothing any more.
// What therefore remains after a run: the invoiced sites (inactive) with their reservations /
// orders / rentals / tabs, their invoices + credit notes + verifactu records, the guest users
// that own them, and the payment attempts of those sites.
export const conservativeSweep = (): boolean => isRemote() || process.env.E2E_SWEEP === 'conservative'

export interface SweepCounts {
  invoices: number
  sites: number
  restaurants: number
  tokens: number
  guests: number
  partners: number
  /** Conservative mode: invoiced sites kept (retired inactive) instead of deleted. */
  retained?: number
  /** Conservative mode: of those, newly set inactive by this sweep. */
  retired?: number
}

const PERSISTENT_PARTNER_IDS = Object.values(PARTNERS).map((p) => p.userId)

/** Fresh onboarding-run partners: `ce2e…` ids that are not a persistent rail partner. */
const freshPartnerWhere = { startsWith: E2E_ID_PREFIX, notIn: PERSISTENT_PARTNER_IDS }

export async function sweep(): Promise<SweepCounts> {
  return conservativeSweep() ? sweepConservatively() : sweepEverything()
}

/** Site and restaurant ids an e2e invoice is reachable from (see the header of this section). */
async function invoicedRoots(): Promise<{ siteIds: Set<string>; restaurantIds: Set<string> }> {
  const accountIds = (
    await prisma.partnerAccount.findMany({ where: { userId: { startsWith: E2E_ID_PREFIX } }, select: { userId: true } })
  ).map((p) => p.userId)
  const invoices = await prisma.invoice.findMany({
    where: { accountId: { in: accountIds } },
    select: { paymentRef: true, reservationId: true, orderId: true, tableReservationId: true, tableTabId: true },
  })
  const refs = [...new Set(invoices.map((i) => i.paymentRef).filter((r): r is string => !!r))]
  const ids = (key: 'reservationId' | 'orderId' | 'tableReservationId' | 'tableTabId') =>
    invoices.map((i) => i[key]).filter((v): v is string => !!v)
  const siteIds = new Set<string>()
  const restaurantIds = new Set<string>()
  const [reservations, orders, rentals, tableReservations, tabs] = await Promise.all([
    prisma.reservation.findMany({
      where: { OR: [{ id: { in: ids('reservationId') } }, { paymentRef: { in: refs } }] },
      select: { siteId: true },
    }),
    prisma.order.findMany({
      where: { OR: [{ id: { in: ids('orderId') } }, { paymentRef: { in: refs } }] },
      select: { siteId: true, restaurantId: true },
    }),
    prisma.rentalBooking.findMany({ where: { paymentRef: { in: refs } }, select: { siteId: true } }),
    prisma.tableReservation.findMany({
      where: { OR: [{ id: { in: ids('tableReservationId') } }, { paymentRef: { in: refs } }] },
      select: { restaurantId: true },
    }),
    prisma.tableTab.findMany({
      where: { OR: [{ id: { in: ids('tableTabId') } }, { paymentRef: { in: refs } }] },
      select: { siteId: true, restaurantId: true },
    }),
  ])
  for (const r of [...reservations, ...orders, ...rentals, ...tabs]) if (r.siteId) siteIds.add(r.siteId)
  for (const r of [...orders, ...tableReservations, ...tabs]) if (r.restaurantId) restaurantIds.add(r.restaurantId)
  // A restaurant and its linked site stand or fall together (orders / tabs hang off both).
  const linked = await prisma.restaurant.findMany({
    where: { OR: [{ id: { in: [...restaurantIds] } }, { siteId: { in: [...siteIds] } }] },
    select: { id: true, siteId: true },
  })
  for (const r of linked) {
    restaurantIds.add(r.id)
    if (r.siteId) siteIds.add(r.siteId)
  }
  const linkedSites = await prisma.site.findMany({
    where: { OR: [{ id: { in: [...siteIds] } }, { restaurantId: { in: [...restaurantIds] } }] },
    select: { id: true, restaurantId: true },
  })
  for (const s of linkedSites) {
    siteIds.add(s.id)
    if (s.restaurantId) restaurantIds.add(s.restaurantId)
  }
  return { siteIds, restaurantIds }
}

async function sweepConservatively(): Promise<SweepCounts> {
  const { siteIds: keptSites, restaurantIds: keptRestaurants } = await invoicedRoots()
  const keptSiteList = [...keptSites]
  const keptRestaurantList = [...keptRestaurants]
  const e2eSite = { startsWith: E2E_ID_PREFIX, notIn: keptSiteList }
  const e2eRestaurant = { startsWith: E2E_ID_PREFIX, notIn: keptRestaurantList }

  // Retire what stays (idempotent; only ever ce2e rows).
  const retiredSites = await prisma.site.updateMany({
    where: { id: { in: keptSiteList.filter((id) => id.startsWith(E2E_ID_PREFIX)) }, status: { not: 'inactive' } },
    data: { status: 'inactive' },
  })
  await prisma.restaurant.updateMany({
    where: { id: { in: keptRestaurantList.filter((id) => id.startsWith(E2E_ID_PREFIX)) }, publicOnStandaloneApp: true },
    data: { publicOnStandaloneApp: false },
  })

  // Doomed rows only: same order as the full sweep, minus everything that touches an invoice.
  await prisma.paymentAttempt.deleteMany({
    where: {
      OR: [
        { siteId: e2eSite },
        { restaurantId: e2eRestaurant },
        { entityId: { startsWith: E2E_ID_PREFIX } },
      ],
      AND: [
        { OR: [{ siteId: null }, { siteId: { notIn: keptSiteList } }] },
        { OR: [{ restaurantId: null }, { restaurantId: { notIn: keptRestaurantList } }] },
      ],
    },
  })
  await prisma.tableTab.deleteMany({ where: { restaurantId: e2eRestaurant } })
  const restaurants = await prisma.restaurant.deleteMany({ where: { id: e2eRestaurant } })
  const sites = await prisma.site.deleteMany({ where: { id: e2eSite } })
  const tokens = await prisma.securityToken.deleteMany({ where: { id: { startsWith: E2E_ID_PREFIX } } })
  // Guests that still own a payable (those of the kept sites) stay: deleting the user would cascade.
  const guests = await prisma.user.deleteMany({
    where: {
      ...e2eGuestEmailWhere,
      partnerAccount: null,
      reservations: { none: {} },
      orders: { none: {} },
      rentalBookings: { none: {} },
      tableReservations: { none: {} },
    },
  })
  return {
    partners: 0,
    invoices: 0,
    sites: sites.count,
    restaurants: restaurants.count,
    tokens: tokens.count,
    guests: guests.count,
    retained: keptSiteList.filter((id) => id.startsWith(E2E_ID_PREFIX)).length,
    retired: retiredSites.count,
  }
}

async function sweepEverything(): Promise<SweepCounts> {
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
    where: { ...e2eGuestEmailWhere, partnerAccount: null },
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

/**
 * What a sweep would still find — the "no leftovers" check. Conservative mode counts only what it
 * would still delete or retire: active sites / restaurants (retired ones are the documented residue).
 */
export async function leftovers(): Promise<{ sites: number; restaurants: number; guests: number; partners: number }> {
  const live = conservativeSweep() ? { status: { not: 'inactive' } } : {}
  const [sites, restaurants, guests, partners] = await Promise.all([
    prisma.site.count({ where: { id: { startsWith: E2E_ID_PREFIX }, ...live } }),
    prisma.restaurant.count({
      where: { id: { startsWith: E2E_ID_PREFIX }, ...(conservativeSweep() ? { publicOnStandaloneApp: true } : {}) },
    }),
    prisma.user.count({
      where: {
        ...e2eGuestEmailWhere,
        ...(conservativeSweep() ? { reservations: { none: {} }, orders: { none: {} }, rentalBookings: { none: {} }, tableReservations: { none: {} } } : {}),
      },
    }),
    prisma.user.count({ where: { id: freshPartnerWhere } }),
  ])
  return { sites, restaurants, guests, partners }
}
