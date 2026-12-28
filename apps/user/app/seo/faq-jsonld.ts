/**
 * FAQPage JSON-LD (track 037 P4). Pure: the page passes the exact question / answer text it
 * rendered in the request locale, so the markup can never drift from what the guest reads.
 */

export type FaqEntry = { question: string; answer: string }

export function buildFaqJsonLd(entries: FaqEntry[]) {
  return {
    '@context': 'https://schema.org',
    '@type': 'FAQPage',
    mainEntity: entries
      .filter((e) => e.question.trim() !== '' && e.answer.trim() !== '')
      .map((e) => ({
        '@type': 'Question',
        name: e.question.trim(),
        acceptedAnswer: { '@type': 'Answer', text: e.answer.trim() },
      })),
  }
}
