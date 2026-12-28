import { buildRatingFrameHtml, ratingFrameKey } from './frame-html'

/**
 * The Google rating frame (track 037): a minimal same-origin document holding the Places UI Kit
 * rating element, embedded by `components/site/GoogleRating.tsx`. Framing is limited to our own
 * origin in `next.config.mjs` so nobody else can spend the key's quota through it.
 */
export async function GET(request: Request) {
  const params = new URL(request.url).searchParams
  const html = buildRatingFrameHtml(params.get('place'), params.get('lang'), ratingFrameKey())
  if (!html) return new Response('Not found', { status: 404 })
  return new Response(html, {
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      // Short: the document is tiny and a layout fix must reach phones quickly.
      'Cache-Control': 'public, max-age=300',
    },
  })
}
