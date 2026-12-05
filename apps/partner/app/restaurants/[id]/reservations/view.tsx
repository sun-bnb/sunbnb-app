'use client'

import { useCallback, useEffect, useState } from 'react'
import { useTranslations } from 'next-intl'
import {
  ReservationList,
  type ReservationListLabels,
} from '@repo/table-reservations-ui'
import type {
  TableReservationListItem,
  WaitlistEntryRecord,
} from '@repo/table-reservations-core'
import { RestaurantSubNav } from '../RestaurantSubNav'
import { RestaurantHeader } from '../RestaurantHeader'
import {
  getRestaurantReservationsForDay,
  getRestaurantWaitlistForDay,
  removeRestaurantWaitlistEntry,
  markRestaurantReservationSeated,
  markRestaurantReservationDeparted,
  markRestaurantReservationNoShow,
  cancelRestaurantReservation,
  setRestaurantReservationNotes,
} from './actions'

function formatYmd(d: Date): string {
  const yyyy = d.getFullYear()
  const mm = String(d.getMonth() + 1).padStart(2, '0')
  const dd = String(d.getDate()).padStart(2, '0')
  return `${yyyy}-${mm}-${dd}`
}

export default function ReservationsView({ restaurantId }: { restaurantId: string }) {
  const t = useTranslations('Restaurant')

  const [date, setDate] = useState(formatYmd(new Date()))
  const [items, setItems] = useState<TableReservationListItem[]>([])
  const [waitlist, setWaitlist] = useState<WaitlistEntryRecord[]>([])
  const [loading, setLoading] = useState(true)
  // A deposit refund that failed AFTER the seat / cancel committed (deposit stays held).
  const [refundError, setRefundError] = useState<string | null>(null)

  const refresh = useCallback(async () => {
    const [resv, wl] = await Promise.all([
      getRestaurantReservationsForDay(restaurantId, date),
      getRestaurantWaitlistForDay(restaurantId, date),
    ])
    setItems(resv.status === 'ok' ? resv.reservations : [])
    setWaitlist(wl.status === 'ok' ? wl.entries : [])
  }, [restaurantId, date])

  useEffect(() => {
    setLoading(true)
    refresh().finally(() => setLoading(false))
  }, [refresh])

  const labels: ReservationListLabels = {
    dateLabel: t('resDateLabel'),
    filterAll: t('resFilterAll'),
    filterExpected: t('resFilterExpected'),
    filterSeated: t('resFilterSeated'),
    filterDeparted: t('resFilterDeparted'),
    filterNoShow: t('resFilterNoShow'),
    filterCanceled: t('resFilterCanceled'),
    emptyTitle: t('resEmptyTitle'),
    emptyHint: t('resEmptyHint'),
    row: {
      markSeated: t('resActionSeat'),
      markDeparted: t('resActionDepart'),
      markNoShow: t('resActionNoShow'),
      cancel: t('resActionCancel'),
      tableLabel: t('resTable'),
      partyShort: t('resParty'),
      notesPlaceholder: t('resNotesPlaceholder'),
      notesSave: t('resNotesSave'),
      notesSaving: t('saving'),
      notesSaved: t('resNotesSaved'),
      notesEditToggle: t('resNotesToggle'),
      statusExpected: t('resStatusExpected'),
      statusSeated: t('resStatusSeated'),
      statusDeparted: t('resStatusDeparted'),
      statusNoShow: t('resStatusNoShow'),
      statusCanceled: t('resStatusCanceled'),
      noTable: t('resNoTable'),
    },
  }

  return (
    <div className="pt-2">
      <RestaurantSubNav restaurantId={restaurantId} active="reservations" />
      <div className="py-4 space-y-4">
        <RestaurantHeader restaurantId={restaurantId} />
        {refundError && (
          <div
            role="alert"
            className="flex items-start justify-between gap-3 rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700"
          >
            <span>{t('resDepositRefundFailed', { error: refundError })}</span>
            <button type="button" onClick={() => setRefundError(null)} className="shrink-0 font-semibold" aria-label="Dismiss">
              ×
            </button>
          </div>
        )}
        {loading ? (
          <div className="text-sm text-gray-500">{t('loading')}</div>
        ) : (
          // Phone → lg: list then waitlist, stacked. xl+: the waitlist becomes
          // a 22rem side panel beside the day's reservations.
          <div className="flex flex-col gap-4 xl:grid xl:grid-cols-[minmax(0,1fr)_22rem] xl:items-start">
          {/* ReservationList (@repo/table-reservations-ui) renders six MUI filter
              toggles in one non-wrapping group (~390px). Below sm the group is
              capped to the row and scrolls sideways; toggles get 40px tap height. */}
          <div className="min-w-0 max-sm:[&_.MuiToggleButtonGroup-root]:max-w-full max-sm:[&_.MuiToggleButtonGroup-root]:overflow-x-auto max-sm:[&_.MuiToggleButton-root]:min-h-10 max-sm:[&_.MuiToggleButton-root]:shrink-0 max-sm:[&_.MuiToggleButton-root]:whitespace-nowrap">
          <ReservationList
            date={date}
            reservations={items}
            labels={labels}
            onChangeDate={(d) => setDate(d)}
            onMarkSeated={async (id) => {
              const res = await markRestaurantReservationSeated(restaurantId, id)
              if (res.status === 'ok') await refresh()
              if ('refundError' in res && res.refundError) setRefundError(res.refundError)
              return res
            }}
            onMarkDeparted={async (id) => {
              const res = await markRestaurantReservationDeparted(restaurantId, id)
              if (res.status === 'ok') await refresh()
              return res
            }}
            onMarkNoShow={async (id) => {
              const res = await markRestaurantReservationNoShow(restaurantId, id)
              if (res.status === 'ok') await refresh()
              return res
            }}
            onCancel={async (id) => {
              const res = await cancelRestaurantReservation(restaurantId, id)
              if (res.status === 'ok') await refresh()
              if ('refundError' in res && res.refundError) setRefundError(res.refundError)
              return res
            }}
            onUpdateNotes={async (id, notes) => {
              const res = await setRestaurantReservationNotes(restaurantId, id, notes)
              if (res.status === 'ok') await refresh()
              return res
            }}
          />
          </div>

          <section className="min-w-0 rounded-lg border border-gray-200 bg-white">
            <div className="flex items-center justify-between border-b border-gray-100 px-4 py-3">
              <h2 className="text-sm font-semibold text-gray-900">{t('waitlistHeading')}</h2>
              <span className="text-xs text-gray-400">{waitlist.length}</span>
            </div>
            {waitlist.length === 0 ? (
              <p className="px-4 py-3 text-sm text-gray-500">{t('waitlistEmpty')}</p>
            ) : (
              <ul className="divide-y divide-gray-100">
                {waitlist.map((w) => (
                  <li key={w.id} className="flex items-center justify-between gap-3 px-4 py-2.5">
                    <div className="min-w-0">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="truncate text-sm font-medium text-gray-900">{w.guestName}</span>
                        <span className="text-xs text-gray-500">· {t('resParty')} {w.partySize}</span>
                        {w.requestedTime ? (
                          <span className="text-xs text-gray-500">· {w.requestedTime}</span>
                        ) : null}
                        {w.notifiedAt ? (
                          <span className="rounded-sm border border-blue-200 bg-blue-50 px-1.5 py-px text-xs text-blue-600">
                            {t('waitlistNotified')}
                          </span>
                        ) : null}
                      </div>
                      <div className="truncate text-xs text-gray-500">
                        {w.guestEmail}
                        {w.guestPhone ? ` · ${w.guestPhone}` : ''}
                      </div>
                    </div>
                    <button
                      type="button"
                      onClick={async () => {
                        const res = await removeRestaurantWaitlistEntry(restaurantId, w.id)
                        if (res.status === 'ok') await refresh()
                      }}
                      className="-mr-2 inline-flex min-h-10 shrink-0 items-center rounded-lg px-2 text-xs text-gray-500 hover:text-red-600"
                    >
                      {t('waitlistRemove')}
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </section>
          </div>
        )}
      </div>
    </div>
  )
}
