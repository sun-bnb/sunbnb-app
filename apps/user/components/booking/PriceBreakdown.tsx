/**
 * Venue price + Sunbnb service fee = total, shown before the pay step (EU drip-pricing ban).
 * With no fee (waived / cash / quote unavailable) it renders the total line only.
 */
export default function PriceBreakdown({
  subtotal,
  fee,
  total,
  labels,
  className = '',
}: {
  subtotal: number
  fee: number
  total: number
  labels: { subtotal: string; serviceFee: string; total: string }
  className?: string
}) {
  return (
    <div className={`text-sm text-brand-ink ${className}`}>
      {fee > 0 && (
        <>
          <div className="flex items-center justify-between text-brand-ink/70">
            <span>{labels.subtotal}</span>
            <span className="tabular-nums">€{subtotal.toFixed(2)}</span>
          </div>
          <div className="flex items-center justify-between text-brand-ink/70">
            <span>{labels.serviceFee}</span>
            <span className="tabular-nums">€{fee.toFixed(2)}</span>
          </div>
        </>
      )}
      <div className="mt-1 flex items-center justify-between font-semibold">
        <span>{labels.total}</span>
        <span className="tabular-nums">€{total.toFixed(2)}</span>
      </div>
    </div>
  )
}
