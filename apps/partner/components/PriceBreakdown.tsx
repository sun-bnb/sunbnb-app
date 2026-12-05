'use client'

import { SiteProps } from '@/types/shared'

function round(amount: number) {
  return Math.round(amount * 100) / 100
}

export default function PriceBreakdown({ price, site }: { price: string; site: SiteProps }) {
  const priceNum = Number(price)
  if (!priceNum || priceNum <= 0) return null

  const vatRate = site.vat ?? 0
  const serviceFee = site.serviceFees?.find(f => f.serviceCode === 'sunbed-rental')

  const feeAmount = serviceFee
    ? serviceFee.chargeType === 'fixed'
      ? (serviceFee.feeAmount ?? 0)
      : round(((serviceFee.percentage ?? 0) / 100) * priceNum)
    : 0

  // The service fee is paid by the guest on top of the venue's price; the venue
  // keeps its full price. Partner handles own VAT.
  const guestTotal = round(priceNum + feeAmount)
  const partnerGross = priceNum
  const partnerBase = vatRate > 0
    ? round(partnerGross / (1 + vatRate / 100))
    : partnerGross
  const partnerVat = round(partnerGross - partnerBase)

  return (
    <div className="mt-2 rounded-lg bg-gray-50 border border-gray-200 px-3 py-2.5 text-xs">
      <div className="flex justify-between gap-3 text-gray-500 mb-1">
        <span>Customer pays</span>
        <span>{guestTotal.toFixed(2)} &euro;</span>
      </div>
      {feeAmount > 0 && (
        <div className="flex justify-between gap-3 text-gray-500 mb-1">
          <span>
            Sunbnb service fee
            {serviceFee?.chargeType === 'fixed'
              ? ''
              : ` (${(serviceFee?.percentage ?? 0).toFixed(0)}%)`}
          </span>
          <span>+{feeAmount.toFixed(2)} &euro;</span>
        </div>
      )}
      <div className="border-t border-gray-200 my-1.5" />
      <div className="flex justify-between gap-3 font-medium text-gray-800 mb-1">
        <span>You receive</span>
        <span>{partnerGross.toFixed(2)} &euro;</span>
      </div>
      {vatRate > 0 && (
        <div className="flex justify-between gap-3 text-gray-400">
          <span>incl. VAT {vatRate}%</span>
          <span>{partnerVat.toFixed(2)} &euro;</span>
        </div>
      )}
    </div>
  )
}
