/**
 * The FAQ's structure (track 037 P4). Texts live in `messages/*.json` under `Faq.items.<id>.{q,a}`;
 * every answer was checked against the product as built (see the track log) and must be re-checked
 * when the flow it describes changes. Pure, so the page and tests share one list.
 */
export const FAQ_GROUPS = [
  { id: 'booking', titleKey: 'groupBooking', items: ['book', 'account'] },
  { id: 'payment', titleKey: 'groupPayment', items: ['price', 'methods', 'receipt'] },
  { id: 'cancel', titleKey: 'groupCancel', items: ['cancel', 'venueCancels'] },
  { id: 'beach', titleKey: 'groupBeach', items: ['food', 'rentals'] },
  { id: 'help', titleKey: 'groupHelp', items: ['who'] },
] as const

export type FaqItemId = (typeof FAQ_GROUPS)[number]['items'][number]
