/**
 * Shown the instant /sites is navigated to, while the list is fetched on the server. It also
 * makes the route prefetchable: with a loading boundary the router can fetch this shell ahead
 * of the click (the landing page does, see app/view.tsx), which wakes the server function too.
 *
 * In the `(list)` group on purpose: a loading.tsx directly in sites/ would also wrap
 * /sites/[id] and flash this list skeleton on every venue page navigation.
 *
 * Mirrors the outer layout of ../view.tsx (header row + card grid) so nothing shifts when the
 * real list replaces it.
 */
export default function SitesLoading() {
  return (
    <div className="mx-auto pt-[80px] bg-cream max-w-5xl min-h-screen" aria-busy="true">
      <div className="flex justify-between items-center py-3 px-3 md:px-4 lg:px-6">
        <div className="animate-pulse">
          <div className="h-3 w-24 rounded bg-gray-200" />
          <div className="mt-2 h-3.5 w-40 rounded bg-gray-200" />
        </div>
        <div className="h-8 w-36 rounded-full bg-white/60 border border-gray-200" />
      </div>
      <div className="mt-3 px-2 md:px-4 lg:px-6 space-y-4 md:space-y-0 md:grid md:grid-cols-2 lg:grid-cols-3 md:gap-5 lg:gap-6">
        {[0, 1, 2, 3, 4, 5].map((i) => (
          <div key={i} className="bg-white rounded-xl overflow-hidden shadow-soft animate-pulse">
            <div className="h-[200px] w-full bg-gray-100" />
            <div className="p-3 space-y-2.5">
              <div className="h-3.5 w-2/5 rounded bg-gray-200" />
              <div className="h-3 w-full rounded bg-gray-100" />
              <div className="h-3 w-4/5 rounded bg-gray-100" />
            </div>
          </div>
        ))}
      </div>
    </div>
  )
}
