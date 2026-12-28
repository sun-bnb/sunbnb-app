'use client'

import React, { useState, useEffect } from 'react'
import { DayPicker, type DateRange } from 'react-day-picker'
import dayjs from 'dayjs'
import { useLocale } from 'next-intl'

import { formatStay } from '@/app/(app)/sites/[id]/day-strip'

interface DateRangeSelectorProps {
  value: [string | null, string | null]
  onChange: (range: [string | null, string | null]) => void
  disabled?: boolean
  label?: string
  alwaysOpen?: boolean
  onOpen?: () => void
  onOpenChange?: (isOpen: boolean) => void
  /** Pick ONE day (hourly rental): the first tap commits [day, day]. */
  single?: boolean
}

export default function DateRangeSelector({
  value,
  onChange,
  disabled,
  label = 'From – To',
  alwaysOpen = false,
  onOpen,
  onOpenChange,
  single = false,
}: DateRangeSelectorProps) {
  const locale = useLocale()
  const [open, setOpen] = useState(alwaysOpen)
  // Local draft range — starts empty when picker opens so first click picks a fresh "from"
  const [draft, setDraft] = useState<DateRange | undefined>(undefined)
  // Explicit click counter: 0 = just opened, 1 = picked "from", 2 = picked "to"
  const [clicks, setClicks] = useState(0)

  const from = value[0] ? new Date(value[0]) : undefined
  const to = value[1] ? new Date(value[1]) : undefined

  // When alwaysOpen, initialise the calendar highlight from the incoming value
  // (e.g. when Redux default kicks in after availability loads).
  // Only update while the user isn't mid-selection (draft has no pending "from").
  useEffect(() => {
    if (alwaysOpen && from) {
      setDraft(prev =>
        prev?.to !== undefined || prev === undefined ? { from: from!, to } : prev
      )
    }
  }, [alwaysOpen, value[0], value[1]])

  useEffect(() => {
    if (!alwaysOpen) onOpenChange?.(open)
  }, [open, alwaysOpen, onOpenChange])

  // Human, localized dates ("Thu, 19 Nov – Sat, 21 Nov"; one day for a
  // same-day range). The ISO `YYYY-MM-DD – YYYY-MM-DD` this replaced read as
  // data rather than as a control guests could tap.
  const displayText = from
    ? to
      ? formatStay(locale, from, to)
      : `${formatStay(locale, from)} – …`
    : label

  const handleDayClick = (day: Date) => {
    if (single) {
      setDraft({ from: day, to: day })
      onChange([dayjs(day).startOf('day').toISOString(), dayjs(day).endOf('day').toISOString()])
      if (!alwaysOpen) setTimeout(() => setOpen(false), 250)
      return
    }
    const step = clicks + 1
    setClicks(step)

    if (step === 1) {
      // First click: always use the exact clicked day as new "from"
      setDraft({ from: day, to: undefined })
    } else {
      // Second click: set "to", ensuring from < to
      const prevFrom = draft?.from
      if (!prevFrom) return

      const [rangeFrom, rangeTo] = day < prevFrom
        ? [day, prevFrom]
        : [prevFrom, day]

      setDraft({ from: rangeFrom, to: rangeTo })
      onChange([
        dayjs(rangeFrom).startOf('day').toISOString(),
        dayjs(rangeTo).endOf('day').toISOString(),
      ])
      if (alwaysOpen) {
        setClicks(0)
      } else {
        setTimeout(() => setOpen(false), 250)
      }
    }
  }

  const pickerContent = (
    <DayPicker
      modifiers={{
        rangeStart: draft?.from ? [draft.from] : [],
        rangeEnd: draft?.to ? [draft.to] : [],
        inRange: draft?.from && draft?.to
          ? { after: draft.from, before: draft.to }
          : [],
        selected: draft?.from && draft?.to
          ? { from: draft.from, to: draft.to }
          : draft?.from
            ? [draft.from]
            : [],
      }}
      modifiersClassNames={{
        rangeStart: 'rdp-range_start rdp-selected',
        rangeEnd: 'rdp-range_end rdp-selected',
        inRange: 'rdp-range_middle',
        selected: 'rdp-selected',
      }}
      // Bookings start today at the earliest — past days are not choosable.
      disabled={{ before: dayjs().startOf('day').toDate() }}
      onDayClick={(day, modifiers) => {
        if (!modifiers.disabled) handleDayClick(day)
      }}
      numberOfMonths={1}
      defaultMonth={from || new Date()}
      showOutsideDays
    />
  )

  if (alwaysOpen) {
    const picking = clicks === 1  // user clicked "from", waiting for "to"
    const displayFrom = draft?.from ?? from
    const displayTo = picking ? undefined : (draft?.to ?? to)

    return (
      <div className="w-full">
        {!single && (
        <div className="flex items-stretch gap-2 mb-3">
          <div className={`flex-1 rounded-lg border px-3 py-2 transition-colors ${picking ? 'border-gray-900 bg-white' : 'border-gray-200 bg-white'}`}>
            <div className="text-[10px] font-semibold uppercase tracking-widest text-gray-400 mb-0.5">{(label.split('–')[0] ?? '').trim()}</div>
            {displayFrom ? (
              <>
                <div className="text-sm font-semibold text-gray-900 leading-tight">{dayjs(displayFrom).format('D MMM YYYY')}</div>
                <div className="text-[11px] text-gray-400">{dayjs(displayFrom).format('dddd')}</div>
              </>
            ) : (
              <div className="text-sm text-gray-400">—</div>
            )}
          </div>
          <div className="flex items-center text-gray-300 text-base select-none">→</div>
          <div className={`flex-1 rounded-lg border px-3 py-2 transition-colors ${picking ? 'border-dashed border-gray-300 bg-gray-50' : 'border-gray-200 bg-white'}`}>
            <div className="text-[10px] font-semibold uppercase tracking-widest text-gray-400 mb-0.5">{label.split('–')[1]?.trim() ?? 'To'}</div>
            {displayTo ? (
              <>
                <div className="text-sm font-semibold text-gray-900 leading-tight">{dayjs(displayTo).format('D MMM YYYY')}</div>
                <div className="text-[11px] text-gray-400">{dayjs(displayTo).format('dddd')}</div>
              </>
            ) : (
              <div className="text-sm text-gray-400">{picking ? '…' : '—'}</div>
            )}
          </div>
        </div>
        )}
        <div className="bg-white rounded-lg border border-gray-200 py-2 px-2">
          {pickerContent}
        </div>
      </div>
    )
  }

  return (
    <div className="w-full">
      <div className="relative mt-2">
        <button
          type="button"
          disabled={disabled}
          aria-label={from ? `${label}: ${displayText}` : label}
          aria-expanded={open}
          onClick={() => {
            if (!disabled) {
              const next = !open
              setOpen(next)
              if (next) {
                // Show current selection initially; first click will start fresh
                setDraft(from ? { from, to } : undefined)
                setClicks(0)
                if (onOpen) onOpen()
              }
            }
          }}
          className={`
            w-full px-3 py-[15.5px] text-base rounded
            flex items-center justify-center gap-2
            border transition-colors
            ${disabled
              ? 'bg-gray-50 text-gray-400 border-gray-200 cursor-not-allowed'
              : 'bg-white text-gray-900 border-gray-300 hover:border-gray-900 cursor-pointer'}
            focus:outline-hidden
          `}
        >
          <svg className="pointer-events-none h-5 w-5 shrink-0 text-gray-500" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden="true">
            <rect x="3" y="4.5" width="14" height="12.5" rx="2" />
            <path d="M3 8.5h14M7 2.5v4M13 2.5v4" strokeLinecap="round" />
          </svg>
          <span className={`pointer-events-none truncate ${from ? 'text-gray-900' : 'text-gray-500'}`}>
            {displayText}
          </span>
          <svg className={`pointer-events-none h-4 w-4 shrink-0 text-gray-400 transition-transform ${open ? 'rotate-180' : ''}`} viewBox="0 0 20 20" fill="currentColor" aria-hidden="true">
            <path fillRule="evenodd" d="M5.23 7.21a.75.75 0 011.06.02L10 11.17l3.71-3.94a.75.75 0 111.08 1.04l-4.25 4.5a.75.75 0 01-1.08 0l-4.25-4.5a.75.75 0 01.02-1.06z" clipRule="evenodd" />
          </svg>
        </button>
      </div>

      {open && (
        <div className="mt-2 bg-white rounded-lg border border-gray-200 py-2 px-2">
          {pickerContent}
        </div>
      )}
    </div>
  )
}
