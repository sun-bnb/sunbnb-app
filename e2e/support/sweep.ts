import { prisma } from './prisma'
import { E2E_GUEST_EMAIL_DOMAIN, E2E_ID_PREFIX } from './ids'

// Deletes everything the suite created, in FK-safe order, and nothing else:
//   - invoices issued under an e2e partner account (Invoice.reservation is SET NULL on delete,
//     so they would outlive their site),
//   - sites whose id starts with `ce2e` (cascades: seats, units, reservations, orders, rentals,
//     site-level fees, till entries, cap entries, working hours),
//   - manage tokens whose id starts with `ce2e`,
//   - guest users `@e2e.sunbnb.invalid`.
// It never deletes the persistent e2e partner rows (User / PartnerAccount / Subscription): their
// emails are on another domain (`@partner.e2e.sunbnb.invalid`). Never TRUNCATE.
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
  tokens: number
  guests: number
}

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

  const sites = await prisma.site.deleteMany({ where: { id: { startsWith: E2E_ID_PREFIX } } })
  const tokens = await prisma.securityToken.deleteMany({ where: { id: { startsWith: E2E_ID_PREFIX } } })
  const guests = await prisma.user.deleteMany({
    where: { email: { endsWith: `@${E2E_GUEST_EMAIL_DOMAIN}` }, partnerAccount: null },
  })

  return { invoices: invoices.count, sites: sites.count, tokens: tokens.count, guests: guests.count }
}

/** What a sweep would still find — the "no leftovers" check. */
export async function leftovers(): Promise<{ sites: number; guests: number }> {
  const [sites, guests] = await Promise.all([
    prisma.site.count({ where: { id: { startsWith: E2E_ID_PREFIX } } }),
    prisma.user.count({ where: { email: { endsWith: `@${E2E_GUEST_EMAIL_DOMAIN}` } } }),
  ])
  return { sites, guests }
}
