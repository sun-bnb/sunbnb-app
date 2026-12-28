'use client'

import FinalPriceHelper from '@/components/FinalPriceHelper'
import React, { useState, useMemo, useCallback, useRef, useEffect } from 'react'
import { useRouter } from 'next/navigation'
import Link from 'next/link'
import { useTranslations } from 'next-intl'
import PlanFeeNotes from '../../plan-fee-notes'
import {
  APIProvider,
  ControlPosition,
  Map,
  AdvancedMarker,
} from '@vis.gl/react-google-maps'
import Button from '@mui/material/Button'
import TextField from '@mui/material/TextField'
import Switch from '@mui/material/Switch'
import IconButton from '@mui/material/IconButton'
import Dialog from '@mui/material/Dialog'
import DialogTitle from '@mui/material/DialogTitle'
import DialogContent from '@mui/material/DialogContent'
import DialogContentText from '@mui/material/DialogContentText'
import DialogActions from '@mui/material/DialogActions'
import CircularProgress from '@mui/material/CircularProgress'
import AddIcon from '@mui/icons-material/Add'
import DeleteOutlineIcon from '@mui/icons-material/DeleteOutlined'
import PaymentsIcon from '@mui/icons-material/Payments'
import EventAvailableIcon from '@mui/icons-material/EventAvailable'
import CheckCircleIcon from '@mui/icons-material/CheckCircle'
import CloudDoneIcon from '@mui/icons-material/CloudDone'
import SyncIcon from '@mui/icons-material/Sync'
import WarningAmberIcon from '@mui/icons-material/WarningAmber'
import VisibilityIcon from '@mui/icons-material/Visibility'
import VisibilityOffIcon from '@mui/icons-material/VisibilityOff'

import SurfingIcon from '@mui/icons-material/Surfing'

import CardTerminalsCard from './CardTerminalsCard'

import { useSite } from '@/app/sites/site-context'
import { reconcileFields, cancelPendingSave } from '@/lib/resync'
import { ServiceFee } from '@/types/shared'
import { PROVIDER_LABELS } from '@repo/data/payment-providers/availability'
import type { ReadinessStatus } from '@repo/data/payment-providers/readiness'
import { trackOnce } from '@/components/Analytics'
import MapHandler from '@/components/maps/map-handler'
import { CustomMapControl } from '@/components/maps/map-control'
import { PlaceAutocompleteClassic } from '@/components/maps/autocomplete-classic'
import {
  saveGeneral,
  setGooglePlaceId,
  deleteSite,
  setSiteStatus,
  setPartialGroupBooking,
} from '../site-actions'
import { addWorkingHours, deleteWorkingHours, updateWorkingHours } from '../working-hours-actions'
import { toggleSiteFeature } from '../rentals/actions'

function round(amount: number) {
  return Math.round(amount * 100) / 100
}


function computeServiceFee(serviceFee: ServiceFee | undefined, itemPrice: number) {
  if (!serviceFee) return 0
  return serviceFee.chargeType === 'fixed'
    ? (serviceFee.feeAmount ?? 0)
    : round(((serviceFee.percentage ?? 0) / 100) * itemPrice)
}

// "12% " for percentage fees, "" for fixed — prefixes the € amount in the breakdown.
function feePctPrefix(fee: ServiceFee | undefined) {
  return fee && fee.chargeType !== 'fixed' ? `${(fee.percentage ?? 0).toFixed(0)}% ` : ''
}

// True when the resolved fee comes from a site/account override (a custom rate)
// rather than the partner's base subscription tier.
function isCustomFee(fee: ServiceFee | undefined) {
  return !!(fee?.accountId || fee?.siteId)
}

function PriceBreakdown({
  price,
  vat: vatStr,
  serviceFees,
  baseServiceFees,
  tier,
}: {
  price: string
  vat: string
  serviceFees?: ServiceFee[]
  baseServiceFees?: ServiceFee[]
  tier: string
}) {
  const t = useTranslations('SiteGeneral')
  const priceNum = Number(price)
  if (!priceNum || priceNum <= 0) return null

  const vatRate = Number(vatStr) || 0
  const serviceFee = serviceFees?.find(f => f.serviceCode === 'sunbed-rental')
  const baseFee = baseServiceFees?.find(f => f.serviceCode === 'sunbed-rental')

  const feeAmount = computeServiceFee(serviceFee, priceNum)
  const baseFeeAmount = computeServiceFee(baseFee, priceNum)
  // Show the base tier fee struck through over the custom fee when a custom
  // (site/account) rate applies and actually differs from the base.
  const showCustomFee = isCustomFee(serviceFee) && baseFeeAmount !== feeAmount

  // The Sunbnb service fee is paid by the guest on top of the venue's price;
  // the venue keeps its full price (never deducted from the sale).
  const guestTotal = round(priceNum + feeAmount)
  const partnerGross = priceNum
  const partnerBase = vatRate > 0
    ? round(partnerGross / (1 + vatRate / 100))
    : partnerGross
  const partnerVat = round(partnerGross - partnerBase)

  return (
    <div className="mt-3 rounded-lg bg-gray-50 border border-gray-200 px-3 py-2.5 text-xs">
      <div className="flex justify-between text-gray-500 mb-1">
        <span>{t('customerPays')}</span>
        <span>{guestTotal.toFixed(2)} &euro;</span>
      </div>
      {showCustomFee ? (
        <div className="flex justify-between mb-1">
          <span className="text-gray-500">
            {t('serviceFee')}
            <span className="ml-1.5 inline-block rounded-sm bg-indigo-50 px-1 text-[10px] font-medium text-indigo-600 align-middle">
              {t('customRate')}
            </span>
          </span>
          <span className="text-right leading-tight">
            <span className="block text-gray-400 line-through">
              {feePctPrefix(baseFee)}+{baseFeeAmount.toFixed(2)} &euro;
            </span>
            <span className="block text-gray-600">
              {feePctPrefix(serviceFee)}+{feeAmount.toFixed(2)} &euro;
            </span>
          </span>
        </div>
      ) : feeAmount > 0 ? (
        <div className="flex justify-between text-gray-500 mb-1">
          <span>
            {t('serviceFee')}
            {serviceFee?.chargeType === 'fixed'
              ? ''
              : ` (${(serviceFee?.percentage ?? 0).toFixed(0)}%)`}
          </span>
          <span>+{feeAmount.toFixed(2)} &euro;</span>
        </div>
      ) : null}
      <div className="border-t border-gray-200 my-1.5" />
      <div className="flex justify-between font-medium text-gray-800 mb-1">
        <span>{t('youReceive')}</span>
        <span>{partnerGross.toFixed(2)} &euro;</span>
      </div>
      {vatRate > 0 && (
        <div className="flex justify-between text-gray-400">
          <span>{t('inclVat', { rate: vatRate })}</span>
          <span>{partnerVat.toFixed(2)} &euro;</span>
        </div>
      )}
      {!serviceFee && (
        <div className="flex justify-between text-gray-400 italic">
          <span>{t('noServiceFee')}</span>
        </div>
      )}
    </div>
  )
}

// Example Mollie processing fee rate. Actual fees depend on the payment method
// (iDEAL, card, Bancontact, etc.) and transaction size — see partner's Mollie
// dashboard for live rates. This is rendered as a disclosure for partners.
const MOLLIE_EXAMPLE_PCT = 1.8
const MOLLIE_EXAMPLE_FIXED = 0.25
const MOLLIE_EXAMPLE_QTY = 2

function MolliePaymentExample({
  price,
  vat: vatStr,
  serviceFees,
  baseServiceFees,
}: {
  price: string
  vat: string
  serviceFees?: ServiceFee[]
  baseServiceFees?: ServiceFee[]
}) {
  const t = useTranslations('SiteGeneral')
  const priceNum = Number(price)
  if (!priceNum || priceNum <= 0) return null

  const vatRate = Number(vatStr) || 0
  const serviceFee = serviceFees?.find(f => f.serviceCode === 'sunbed-rental')
  const baseFee = baseServiceFees?.find(f => f.serviceCode === 'sunbed-rental')

  // The Sunbnb service fee is paid by the guest on top of the venue's price, once
  // per payment (a fixed fee is not multiplied by the number of sunbeds).
  // Mollie's processing fee also applies once per payment, on what the guest pays.
  const venueTotal = round(priceNum * MOLLIE_EXAMPLE_QTY)
  const serviceFeeTotal = computeServiceFee(serviceFee, venueTotal)
  const baseServiceFeeTotal = computeServiceFee(baseFee, venueTotal)
  const customerTotal = round(venueTotal + serviceFeeTotal)
  const showCustomFee = isCustomFee(serviceFee) && baseServiceFeeTotal !== serviceFeeTotal
  const mollieFee = round(
    (MOLLIE_EXAMPLE_PCT / 100) * customerTotal + MOLLIE_EXAMPLE_FIXED
  )
  const partnerGross = round(venueTotal - mollieFee)
  const partnerBase = vatRate > 0
    ? round(partnerGross / (1 + vatRate / 100))
    : partnerGross
  const partnerVat = round(partnerGross - partnerBase)

  return (
    <div className="mt-3 rounded-lg bg-blue-50 border border-blue-100 px-3 py-2.5 text-xs">
      <div className="text-[11px] text-blue-700 font-medium mb-1.5">
        {t('mollieExampleTitle', { count: MOLLIE_EXAMPLE_QTY })}
      </div>
      <div className="flex justify-between text-gray-500 mb-1">
        <span>{t('customerPaysCount', { count: MOLLIE_EXAMPLE_QTY })}</span>
        <span>{customerTotal.toFixed(2)} &euro;</span>
      </div>
      {showCustomFee ? (
        <div className="flex justify-between mb-1">
          <span className="text-gray-500">
            {t('serviceFee')}
            <span className="ml-1.5 inline-block rounded-sm bg-indigo-50 px-1 text-[10px] font-medium text-indigo-600 align-middle">
              {t('customRate')}
            </span>
          </span>
          <span className="text-right leading-tight">
            <span className="block text-gray-400 line-through">+{baseServiceFeeTotal.toFixed(2)} &euro;</span>
            <span className="block text-gray-600">+{serviceFeeTotal.toFixed(2)} &euro;</span>
          </span>
        </div>
      ) : serviceFeeTotal > 0 ? (
        <div className="flex justify-between text-gray-500 mb-1">
          <span>{t('serviceFee')}</span>
          <span>+{serviceFeeTotal.toFixed(2)} &euro;</span>
        </div>
      ) : null}
      <div className="flex justify-between text-gray-500 mb-1">
        <span>
          {t('mollieFee', {
            pct: MOLLIE_EXAMPLE_PCT.toString(),
            fixed: MOLLIE_EXAMPLE_FIXED.toFixed(2),
          })}
        </span>
        <span className="text-red-500">&minus;{mollieFee.toFixed(2)} &euro;</span>
      </div>
      <div className="border-t border-blue-100 my-1.5" />
      <div className="flex justify-between font-medium text-gray-800 mb-1">
        <span>{t('youReceive')}</span>
        <span>{partnerGross.toFixed(2)} &euro;</span>
      </div>
      {vatRate > 0 && (
        <div className="flex justify-between text-gray-400">
          <span>{t('inclVat', { rate: vatRate })}</span>
          <span>{partnerVat.toFixed(2)} &euro;</span>
        </div>
      )}
      <div className="text-[10px] text-gray-400 italic mt-1.5">
        {t('mollieFeeNote')}
      </div>
    </div>
  )
}

type Slot = { id: string; day: number; openTime: Date; closeTime: Date }

function WorkingHoursSlot({
  slot,
  timeToLabel,
  formatTime,
  onSave,
  onDelete,
}: {
  slot: Slot
  timeToLabel: string
  formatTime: (d: Date) => string
  onSave: (id: string, openTime: string, closeTime: string) => Promise<void> | void
  onDelete: (id: string) => Promise<void> | void
}) {
  const initialOpen = formatTime(slot.openTime)
  const initialClose = formatTime(slot.closeTime)
  const [openTime, setOpenTime] = useState(initialOpen)
  const [closeTime, setCloseTime] = useState(initialClose)

  // Resync local inputs when the server returns updated values for this slot.
  useEffect(() => {
    setOpenTime(initialOpen)
    setCloseTime(initialClose)
  }, [initialOpen, initialClose])

  const commit = (nextOpen: string, nextClose: string) => {
    if (nextOpen === initialOpen && nextClose === initialClose) return
    if (!/^\d{2}:\d{2}$/.test(nextOpen) || !/^\d{2}:\d{2}$/.test(nextClose)) return
    onSave(slot.id, nextOpen, nextClose)
  }

  const inputCls =
    'flex-1 min-w-0 sm:flex-none min-h-[36px] sm:min-h-0 text-sm text-gray-700 bg-transparent border border-gray-200 rounded-sm px-1.5 py-0.5 focus:outline-hidden focus:border-blue-400'

  return (
    <div className="flex items-center gap-2 w-full sm:w-auto">
      <input
        type="time"
        value={openTime}
        onChange={e => setOpenTime(e.target.value)}
        onBlur={() => commit(openTime, closeTime)}
        className={inputCls}
      />
      <span className="text-xs text-gray-400">{timeToLabel}</span>
      <input
        type="time"
        value={closeTime}
        onChange={e => setCloseTime(e.target.value)}
        onBlur={() => commit(openTime, closeTime)}
        className={inputCls}
      />
      <IconButton size="small" onClick={() => onDelete(slot.id)}>
        <DeleteOutlineIcon fontSize="small" className="text-gray-400" />
      </IconButton>
    </div>
  )
}

const WEEK_DAYS = [
  { key: '1', short: 'Mon', label: 'Monday' },
  { key: '2', short: 'Tue', label: 'Tuesday' },
  { key: '3', short: 'Wed', label: 'Wednesday' },
  { key: '4', short: 'Thu', label: 'Thursday' },
  { key: '5', short: 'Fri', label: 'Friday' },
  { key: '6', short: 'Sat', label: 'Saturday' },
  { key: '7', short: 'Sun', label: 'Sunday' },
]

const READINESS_BADGE: Record<ReadinessStatus, { key: string; cls: string }> = {
  ready: { key: 'statusReady', cls: 'bg-green-50 text-green-700' },
  in_progress: { key: 'statusInProgress', cls: 'bg-amber-50 text-amber-700' },
  in_review: { key: 'statusInReview', cls: 'bg-amber-50 text-amber-700' },
  needs_data: { key: 'statusNeedsData', cls: 'bg-amber-50 text-amber-700' },
  restricted: { key: 'statusRestricted', cls: 'bg-red-50 text-red-700' },
  not_connected: { key: 'statusNotConnected', cls: 'bg-gray-100 text-gray-600' },
}

type SaveStatus = 'idle' | 'saving' | 'saved' | 'error'

type GeneralServerKey = 'name' | 'type' | 'price' | 'vat' | 'status' | 'partial'

function generalSnapshot(site: {
  name?: string | null; type?: string | null; price?: unknown; vat?: unknown; status?: string | null
  partialGroupBookingEnabled?: boolean | null
}): Record<GeneralServerKey, string> {
  return {
    name: site.name || '',
    type: site.type ?? 'paid',
    price: (site.price as { toString(): string } | null | undefined)?.toString() || '',
    vat: (site.vat as { toString(): string } | null | undefined)?.toString() || '',
    status: site.status ?? 'hidden',
    partial: String(site.partialGroupBookingEnabled ?? false),
  }
}

export default function GeneralView() {
  const { site, apiKey } = useSite()
  const router = useRouter()
  const t = useTranslations('SiteGeneral')
  const tp = useTranslations('Payments')
  const readiness = site.paymentReadiness
  // Effective provider = the one guests actually pay with (Site.paymentProvider).
  const effectiveProvider = readiness?.provider ?? null

  const [selectedPlace, setSelectedPlace] =
    useState<google.maps.places.PlaceResult | null>(null)

  const [googlePlaceId, setGooglePlaceIdState] = useState<string | null>(site.googlePlaceId ?? null)
  const [placeIdError, setPlaceIdError] = useState(false)
  const [placeIdBusy, setPlaceIdBusy] = useState(false)
  const [name, setName] = useState(site.name || '')
  const [siteType, setSiteType] = useState(site.type ?? 'paid')
  const [price, setPrice] = useState(site.price?.toString() || '')
  const [vat, setVat] = useState(site.vat?.toString() || '')
  const [mapCoords, setMapCoords] = useState<{ lat: number; lng: number }>(
    { lat: +site.locationLat!, lng: +site.locationLng! }
  )
  const [siteStatus, setSiteStatusLocal] = useState(site.status ?? 'hidden')
  // Going live needs a plan (setSiteStatus refuses 'active' while not subscribed).
  const [statusError, setStatusError] = useState<string | null>(null)
  const canGoLive = ((site as any).canTakePayments ?? true) as boolean
  const [saveStatus, setSaveStatus] = useState<SaveStatus>('idle')
  const [deleteDialogOpen, setDeleteDialogOpen] = useState(false)
  const [deleting, setDeleting] = useState(false)
  const [features, setFeatures] = useState<string[]>(site.features || ['sunbeds'])
  const [partialGroupBooking, setPartialGroupBookingLocal] = useState(
    site.partialGroupBookingEnabled ?? false,
  )
  const [layoutMode, setLayoutMode] = useState<'geo' | 'schematic'>(
    (site.layoutMode as 'geo' | 'schematic' | undefined) ?? 'geo',
  )
  const [layoutWidth, setLayoutWidth] = useState(site.layoutWidth?.toString() ?? '50')
  const [layoutHeight, setLayoutHeight] = useState(site.layoutHeight?.toString() ?? '35')
  const [layoutLockedReason, setLayoutLockedReason] = useState<string | null>(null)
  // Layout mode lock is based on map-placed items only; pool seats (status:'pool') don't count
  const layoutLocked = (site.inventoryItems?.filter(i => i.status !== 'pool').length ?? 0) > 0

  // Google listing: a discrete pick saved by its own action (not the debounced general autosave).
  const linkGooglePlace = useCallback(async (next: string | null) => {
    setPlaceIdBusy(true)
    setPlaceIdError(false)
    try {
      const result = await setGooglePlaceId({ id: site.id!, googlePlaceId: next })
      if (result.status === 'ok') setGooglePlaceIdState(next)
      else setPlaceIdError(true)
    } catch {
      setPlaceIdError(true)
    } finally {
      setPlaceIdBusy(false)
    }
  }, [site.id])
  const placeBias = useMemo(
    () => ({ lat: Number(site.locationLat), lng: Number(site.locationLng) }),
    [site.locationLat, site.locationLng],
  )

  const debounceRef = useRef<NodeJS.Timeout | null>(null)
  const savedTimerRef = useRef<NodeJS.Timeout | null>(null)

  // The server's value for each form field as WE last knew it (initial props, a completed save, or a
  // resync). The assistant can change the site underneath this form; the effect below reconciles
  // against this snapshot so a stale local value is never auto-saved over an applied change.
  const serverRef = useRef<Record<GeneralServerKey, string>>(generalSnapshot(site))

  const doSave = useCallback(async (overrides?: {
    name?: string
    type?: string
    price?: string
    vat?: string
    lat?: string
    lng?: string
    layoutMode?: 'geo' | 'schematic'
    layoutWidth?: string
    layoutHeight?: string
  }) => {
    setSaveStatus('saving')
    try {
      const result = await saveGeneral({
        id: site.id!,
        name: overrides?.name ?? name,
        type: overrides?.type ?? siteType,
        price: overrides?.price ?? price,
        vat: overrides?.vat ?? vat,
        locationLat: overrides?.lat ?? mapCoords.lat.toString(),
        locationLng: overrides?.lng ?? mapCoords.lng.toString(),
        ...(overrides?.layoutMode !== undefined ? { layoutMode: overrides.layoutMode } : {}),
        ...(overrides?.layoutWidth !== undefined ? { layoutWidth: overrides.layoutWidth } : {}),
        ...(overrides?.layoutHeight !== undefined ? { layoutHeight: overrides.layoutHeight } : {}),
      })
      if (result.status === 'ok') {
        serverRef.current = {
          ...serverRef.current,
          name: overrides?.name ?? name,
          type: overrides?.type ?? siteType,
          price: overrides?.price ?? price,
          vat: overrides?.vat ?? vat,
        }
        setSaveStatus('saved')
        setLayoutLockedReason(null)
        if (savedTimerRef.current) clearTimeout(savedTimerRef.current)
        savedTimerRef.current = setTimeout(() => setSaveStatus('idle'), 3000)
      } else {
        setSaveStatus('error')
        const lockMsg = result.errors?.find(e => e.includes('layout mode'))
        if (lockMsg) setLayoutLockedReason(lockMsg)
      }
    } catch {
      setSaveStatus('error')
    }
  }, [site.id, name, siteType, price, vat, mapCoords])

  const doSaveRef = useRef(doSave)
  doSaveRef.current = doSave

  const scheduleSave = useCallback((overrides?: Parameters<typeof doSave>[0]) => {
    if (debounceRef.current) clearTimeout(debounceRef.current)
    debounceRef.current = setTimeout(() => doSave(overrides), 2000)
  }, [doSave])

  // Immediate save (for clicks like type change, map click)
  const immediateSave = useCallback((overrides?: Parameters<typeof doSave>[0]) => {
    if (debounceRef.current) clearTimeout(debounceRef.current)
    doSave(overrides)
  }, [doSave])

  const SafeAPIProvider = APIProvider as unknown as React.ComponentType<any>
  const SafeMap = Map as unknown as React.ComponentType<any>
  const SafeAdvancedMarker = AdvancedMarker as unknown as React.ComponentType<any>

  const formatTime = (date: Date) => {
    const d = date instanceof Date ? date : new Date(date)
    return `${d.getUTCHours().toString().padStart(2, '0')}:${d.getUTCMinutes().toString().padStart(2, '0')}`
  }

  const [workingHours, setWorkingHours] = useState(site.workingHours ?? [])

  // Resync when the context `site` changes underneath us (assistant Apply/Undo -> SiteProvider
  // refetch). Reset only fields whose server value moved and that the user has not edited, and drop
  // any pending debounced save (its closure holds the stale values).
  const hoursRef = useRef(site.workingHours)
  useEffect(() => {
    const next = generalSnapshot(site)
    const local: Record<GeneralServerKey, string> = {
      name, type: siteType, price, vat, status: siteStatus, partial: String(partialGroupBooking),
    }
    const r = reconcileFields(local, serverRef.current, next)
    serverRef.current = next
    if (r.reset.length > 0) {
      // A pending save held the stale closure; re-arm it so the user's other in-progress edits
      // still save, now reading the latest (reset) state at fire time.
      if (cancelPendingSave(debounceRef)) {
        debounceRef.current = setTimeout(() => { void doSaveRef.current() }, 2000)
      }
      if (r.reset.includes('name')) setName(r.values.name)
      if (r.reset.includes('type')) setSiteType(r.values.type)
      if (r.reset.includes('price')) setPrice(r.values.price)
      if (r.reset.includes('vat')) setVat(r.values.vat)
      if (r.reset.includes('status')) setSiteStatusLocal(r.values.status)
      if (r.reset.includes('partial')) setPartialGroupBookingLocal(r.values.partial === 'true')
    }
    if (site.workingHours !== hoursRef.current) {
      hoursRef.current = site.workingHours
      setWorkingHours(site.workingHours ?? [])
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [site])

  const sortedHours = useMemo(
    () => [...workingHours].sort((a, b) => a.day - b.day),
    [workingHours],
  )

  const hoursForDay = (dayKey: string) =>
    sortedHours.filter(h => h.day === Number(dayKey))

  const applyHoursResult = (result: Awaited<ReturnType<typeof addWorkingHours>>) => {
    if (result.status === 'ok' && result.workingHours) {
      setWorkingHours(result.workingHours)
      setSaveStatus('saved')
      if (savedTimerRef.current) clearTimeout(savedTimerRef.current)
      savedTimerRef.current = setTimeout(() => setSaveStatus('idle'), 3000)
    } else {
      setSaveStatus('error')
    }
  }

  const onAddHours = async (dayKey: string) => {
    setSaveStatus('saving')
    applyHoursResult(
      await addWorkingHours(site.id!, { day: dayKey, openTime: '09:00', closeTime: '18:00' }),
    )
  }

  const onDeleteHours = async (id: string) => {
    setSaveStatus('saving')
    applyHoursResult(await deleteWorkingHours(id))
  }

  const onUpdateHours = async (id: string, openTime: string, closeTime: string) => {
    setSaveStatus('saving')
    applyHoursResult(await updateWorkingHours(id, { openTime, closeTime }))
  }

  const isPaid = siteType === 'paid'
  const tier = (site as any).subscriptionTier ?? 'STARTER'
  const canUseAvailabilityOnly = ((site as any).subscriptionFeatures?.OFF_PLATFORM_BILLING ?? false) as boolean

  return (
    <div className="pt-2 px-4 min-[800px]:px-0">

      {/* Save status indicator — sticky top bar */}
      <div className={`flex items-center justify-center gap-2 px-3 py-2 rounded mb-4 text-sm transition-all ${
        saveStatus === 'saving' ? 'bg-blue-50 border border-blue-200 text-blue-600' :
        saveStatus === 'saved' ? 'bg-green-50 border border-green-200 text-green-600' :
        saveStatus === 'error' ? 'bg-red-50 border border-red-200 text-red-600' :
        'bg-gray-50 border border-gray-200 text-gray-400'
      }`}>
        {saveStatus === 'saving' && <><SyncIcon fontSize="small" className="animate-spin" /> {t('saving')}</>}
        {saveStatus === 'saved' && <><CloudDoneIcon fontSize="small" /> {t('allChangesSaved')}</>}
        {saveStatus === 'error' && <><WarningAmberIcon fontSize="small" /> {t('errorSaving')}</>}
        {saveStatus === 'idle' && <><CloudDoneIcon fontSize="small" /> {t('upToDate')}</>}
      </div>

      {/* Row 1: identity + publishing. Two columns from sm, stacked on phones. */}
      <div className="grid gap-x-10 gap-y-5 sm:grid-cols-2 mb-6">
      {/* Site name */}
      <div className="flex flex-col">
        <h3 className="text-sm font-medium text-gray-700 mb-2">{t('siteName')}</h3>
        <TextField
          fullWidth
          required
          value={name}
          onChange={e => {
            setName(e.target.value)
            scheduleSave({ name: e.target.value })
          }}
          helperText={t('siteNameHelper')}
        />
      </div>

      {/* Site visibility */}
      <div className="flex flex-col">
        <h3 className="text-sm font-medium text-gray-700 mb-2">{t('visibility')}</h3>
        <div className={`flex flex-1 items-center justify-between gap-3 rounded-lg border-2 p-4 transition-all ${
          siteStatus === 'active'
            ? 'border-green-300 bg-green-50'
            : 'border-gray-200 bg-gray-50'
        }`}>
          <div className="flex items-center gap-3">
            {siteStatus === 'active' ? (
              <VisibilityIcon className="text-green-600" />
            ) : (
              <VisibilityOffIcon className="text-gray-400" />
            )}
            <div>
              <div className={`text-sm font-medium ${siteStatus === 'active' ? 'text-green-700' : 'text-gray-700'}`}>
                {siteStatus === 'active' ? t('siteIsLive') : t('siteIsHidden')}
              </div>
              <div className="text-xs text-gray-500">
                {siteStatus === 'active'
                  ? t('siteIsLiveDesc')
                  : t('siteIsHiddenDesc')}
              </div>
            </div>
          </div>
          <Switch
            checked={siteStatus === 'active'}
            onChange={async () => {
              const newStatus = siteStatus === 'active' ? 'hidden' : 'active'
              const result = await setSiteStatus(site.id!, newStatus)
              setStatusError(result.status === 'ok' ? null : (result.errors?.[0] ?? null))
              if (result.status === 'ok') {
                setSiteStatusLocal(newStatus)
                serverRef.current = { ...serverRef.current, status: newStatus }
                if (newStatus === 'active') trackOnce(`site_published:${site.id}`, 'site_published')
              }
            }}
            color="success"
          />
        </div>
        {siteStatus !== 'active' && (!canGoLive || statusError) && (
          <p className="mt-2 text-xs font-medium text-amber-700" role="status">
            {t('subscribeToGoLive')}{' '}
            <Link href="/account/subscription" className="underline underline-offset-2">
              {t('seeSubscription')}
            </Link>
          </p>
        )}
      </div>
      </div>

      {/* Row 2: location, full width */}
      {/* Site location */}
      <div className="mb-5">
        <h3 className="text-sm font-medium text-gray-700 mb-2">{t('location')}</h3>
        <p className="text-xs text-gray-500 mb-3">
          {t('locationDesc')}
        </p>

        <div className="flex items-center gap-2 px-3 py-2 rounded-sm mb-3 text-sm bg-green-50 border border-green-200 text-green-700">
          <CheckCircleIcon fontSize="small" />
          <span>{t('locationCoords', { lat: Number(mapCoords.lat).toFixed(5), lng: Number(mapCoords.lng).toFixed(5) })}</span>
        </div>

        <div className="h-[260px] sm:h-[360px] rounded-sm overflow-hidden border-2 border-green-300">
          <SafeAPIProvider apiKey={apiKey}>
            <SafeMap
              mapId="site-map"
              defaultZoom={15}
              defaultCenter={{ lat: +site.locationLat!, lng: +site.locationLng! }}
              gestureHandling="cooperative"
              disableDefaultUI
              onClick={(e: any) => {
                if (e.detail.latLng) {
                  const { lat, lng } = e.detail.latLng
                  setMapCoords({ lat, lng })
                  immediateSave({ lat: lat.toString(), lng: lng.toString() })
                }
              }}
            >
              <SafeAdvancedMarker position={mapCoords} />
              <CustomMapControl
                controlPosition={ControlPosition.TOP_LEFT}
                onPlaceSelect={setSelectedPlace}
              />
              <MapHandler place={selectedPlace} />
            </SafeMap>
          </SafeAPIProvider>
        </div>
      </div>

      {/* Google listing — id only; guests see the live Google rating on the venue page */}
      <div className="mb-5">
        <h3 className="text-sm font-medium text-gray-700 mb-2">{t('googleListing')}</h3>
        <p className="text-xs text-gray-500 mb-3">{t('googleListingDesc')}</p>
        {googlePlaceId ? (
          <div className="flex flex-wrap items-center gap-3">
            <div className="flex items-center gap-2 px-3 py-2 rounded-sm text-sm bg-green-50 border border-green-200 text-green-700">
              <CheckCircleIcon fontSize="small" />
              <span>{t('googleListingLinked')}</span>
            </div>
            <a
              href={`https://www.google.com/maps/place/?q=place_id:${encodeURIComponent(googlePlaceId)}`}
              target="_blank"
              rel="noopener noreferrer"
              className="text-sm text-blue-600 underline underline-offset-2"
            >
              {t('googleListingView')}
            </a>
            <button
              type="button"
              className="btn-ghost"
              disabled={placeIdBusy}
              onClick={() => linkGooglePlace(null)}
            >
              {t('googleListingRemove')}
            </button>
          </div>
        ) : (
          <div role="group" aria-label={t('googleListingSearch')} className="max-w-md">
            <SafeAPIProvider apiKey={apiKey}>
              <PlaceAutocompleteClassic
                onPlaceIdSelect={(id) => { void linkGooglePlace(id) }}
                biasCenter={placeBias}
              />
            </SafeAPIProvider>
          </div>
        )}
        {placeIdError && (
          <p role="status" className="mt-2 text-xs text-red-600">{t('googleListingError')}</p>
        )}
      </div>

      {/* Row 3: functional groups, two columns from lg (left first when stacked) */}
      <div className="lg:grid lg:grid-cols-2 lg:gap-x-10 lg:items-start border-t border-gray-200 pt-6">
      <div className="min-w-0 mb-2 lg:mb-0">
      <h3 className="text-xs font-semibold uppercase tracking-wide text-gray-400 border-b border-gray-200 pb-2 mb-4">{t('groupPricingPayments')}</h3>

      {/* Billing type — Reservations */}
      <div className="mb-5">
        <h3 className="text-sm font-medium text-gray-700 mb-2">{t('reservationBilling')}</h3>
        <div className="flex flex-col sm:flex-row gap-3">
          <button
            type="button"
            onClick={() => {
              setSiteType('paid')
              immediateSave({ type: 'paid' })
            }}
            className={`flex-1 rounded-lg border-2 p-4 text-left transition-all ${
              isPaid
                ? 'border-blue-500 bg-blue-50'
                : 'border-gray-200 bg-white hover:border-gray-300'
            }`}
          >
            <div className="flex items-center gap-2 mb-1">
              <PaymentsIcon fontSize="small" className={isPaid ? 'text-blue-600' : 'text-gray-400'} />
              <span className={`font-medium text-sm ${isPaid ? 'text-blue-700' : 'text-gray-700'}`}>
                {t('integratedPayments')}
              </span>
            </div>
            <p className="text-xs text-gray-500">
              {t('integratedPaymentsDesc')}
            </p>
          </button>
          <button
            type="button"
            onClick={() => {
              if (!canUseAvailabilityOnly) return
              setSiteType('unpaid')
              setPrice('')
              immediateSave({ type: 'unpaid', price: '' })
            }}
            disabled={!canUseAvailabilityOnly}
            className={`flex-1 rounded-lg border-2 p-4 text-left transition-all ${
              !canUseAvailabilityOnly
                ? 'border-gray-100 bg-gray-50 opacity-60 cursor-not-allowed'
                : !isPaid
                  ? 'border-blue-500 bg-blue-50'
                  : 'border-gray-200 bg-white hover:border-gray-300'
            }`}
          >
            <div className="flex items-center gap-2 mb-1">
              <EventAvailableIcon fontSize="small" className={!canUseAvailabilityOnly ? 'text-gray-300' : !isPaid ? 'text-blue-600' : 'text-gray-400'} />
              <span className={`font-medium text-sm ${!canUseAvailabilityOnly ? 'text-gray-400' : !isPaid ? 'text-blue-700' : 'text-gray-700'}`}>
                {t('offPlatformBilling')}
              </span>
            </div>
            <p className="text-xs text-gray-500">
              {t('offPlatformBillingDesc')}
            </p>
            {!canUseAvailabilityOnly && (
              <p className="text-xs text-amber-600 mt-1.5 font-medium">{t('notInPlan')}</p>
            )}
          </button>
        </div>
      </div>

      {/* Pricing — only for paid */}
      {isPaid && (
        <div className="mb-5">
          <div className="flex flex-col sm:flex-row gap-3">
            <TextField
              fullWidth
              label={t('basePrice')}
              type="number"
              value={price}
              onChange={e => {
                setPrice(e.target.value)
                scheduleSave({ price: e.target.value })
              }}
              placeholder="e.g. 15"
              helperText={t('basePriceHelper')}
            />
            <TextField
              sx={{ width: { xs: '100%', sm: 180 }, flexShrink: 0 }}
              label={t('taxRate')}
              type="number"
              value={vat}
              onChange={e => {
                setVat(e.target.value)
                scheduleSave({ vat: e.target.value })
              }}
              placeholder="e.g. 21"
              helperText={t('taxRateHelper')}
            />
          </div>
          <FinalPriceHelper
            serviceFees={site.serviceFees}
            onPrice={(p) => {
              setPrice(p)
              scheduleSave({ price: p })
            }}
          />
          <PriceBreakdown price={price} vat={vat} serviceFees={site.serviceFees} baseServiceFees={(site as any).baseServiceFees} tier={tier} />
          <PlanFeeNotes tier={tier} />
          {effectiveProvider === 'mollie' && <MolliePaymentExample price={price} vat={vat} serviceFees={site.serviceFees} baseServiceFees={(site as any).baseServiceFees} />}
        </div>
      )}

      {/* Payment provider — read-only; the choice is made per account in Account → Payments */}
      {isPaid && (
        <div className="mb-5">
          <h3 className="text-sm font-medium text-gray-700 mb-2">{t('paymentProvider')}</h3>
          <div className="rounded-lg border border-gray-200 bg-white p-4 flex flex-wrap items-center justify-between gap-3">
            <div className="min-w-0">
              <div className="flex items-center gap-2 flex-wrap">
                <PaymentsIcon fontSize="small" className="text-gray-500" />
                <span className="font-medium text-sm text-gray-900">
                  {effectiveProvider ? PROVIDER_LABELS[effectiveProvider] : tp('noEffective')}
                </span>
                {readiness && (
                  <span className={`badge ${READINESS_BADGE[readiness.status].cls}`}>
                    {tp(READINESS_BADGE[readiness.status].key as any)}
                  </span>
                )}
              </div>
              {effectiveProvider && (
                <p className="text-xs text-gray-500 mt-1">
                  {tp('guestsPayWith', { provider: PROVIDER_LABELS[effectiveProvider] })}
                </p>
              )}
            </div>
            <Link href="/account/payments" className="shrink-0 text-xs font-medium text-gray-700 hover:text-gray-900 hover:underline">
              {t('changePaymentProvider')}
            </Link>
          </div>
        </div>
      )}

      {/* Card at the lounger — depends on the effective provider + country (track 028) */}
      {isPaid && site.id && site.cardPresent === 'terminal-app' && <CardTerminalsCard siteId={site.id} />}
      {isPaid && site.cardPresent === 'tap-to-pay' && (
        <div className="mb-5 rounded-lg border border-gray-200 bg-gray-50 p-4 text-sm text-gray-600">
          {t('tapToPayNote')}
        </div>
      )}

      </div>
      <div className="min-w-0">
      <h3 className="text-xs font-semibold uppercase tracking-wide text-gray-400 border-b border-gray-200 pb-2 mb-4">{t('groupOpeningBooking')}</h3>

      {/* Booking hours */}
      <div className="mb-5">
        <h3 className="text-sm font-medium text-gray-700 mb-1">{t('bookingHours')}</h3>
        <p className="text-xs text-gray-500 mb-3">
          {t('bookingHoursDesc')}
        </p>

        <div className="flex flex-col gap-1">
          {WEEK_DAYS.map(day => {
            const slots = hoursForDay(day.key)
            const isActive = slots.length > 0

            return (
              <div
                key={day.key}
                className={`rounded-lg border px-3 py-2 transition-all ${
                  isActive ? 'border-gray-200 bg-white' : 'border-transparent bg-gray-50'
                }`}
              >
                <div className="flex flex-wrap sm:flex-nowrap items-center gap-2">
                  <Switch
                    size="small"
                    checked={isActive}
                    onChange={async () => {
                      if (isActive) {
                        setSaveStatus('saving')
                        let last: Awaited<ReturnType<typeof deleteWorkingHours>> | null = null
                        for (const s of slots) {
                          last = await deleteWorkingHours(s.id)
                        }
                        if (last) applyHoursResult(last)
                      } else {
                        await onAddHours(day.key)
                      }
                    }}
                  />
                  <span className={`text-sm w-12 ${isActive ? 'font-medium text-gray-800' : 'text-gray-400'}`}>
                    {day.short}
                  </span>

                  {isActive ? (
                    <div className="order-last sm:order-none w-full sm:w-auto sm:flex-1 flex flex-col gap-1">
                      {slots.map(slot => (
                        <WorkingHoursSlot
                          key={slot.id}
                          slot={slot}
                          timeToLabel={t('timeTo')}
                          formatTime={formatTime}
                          onSave={onUpdateHours}
                          onDelete={onDeleteHours}
                        />
                      ))}
                    </div>
                  ) : (
                    <span className="text-xs text-gray-400 italic">{t('closed')}</span>
                  )}

                  {isActive && (
                    <Button
                      size="small"
                      startIcon={<AddIcon fontSize="small" />}
                      onClick={() => onAddHours(day.key)}
                      sx={{ textTransform: 'none', fontSize: '0.7rem', minWidth: 0, ml: { xs: 'auto', sm: 1 } }}
                    >
                      {t('split')}
                    </Button>
                  )}
                </div>
              </div>
            )
          })}
        </div>
        <p className="text-xs text-gray-400 mt-2">
          {t('splitHint')}
        </p>
      </div>

      {features.includes('sunbeds') && (
          <div className="mb-5">
            <h3 className="text-sm font-medium text-gray-700 mb-2">{t('reservationRules')}</h3>
            <p className="text-xs text-gray-500 mb-3">{t('reservationRulesDesc')}</p>
            <div className={`flex items-center justify-between rounded-lg border-2 p-3 transition-all ${
              partialGroupBooking
                ? 'border-blue-300 bg-blue-50'
                : 'border-gray-200 bg-gray-50'
            }`}>
              <div className="flex items-center gap-3">
                <EventAvailableIcon className={partialGroupBooking ? 'text-blue-600' : 'text-gray-400'} />
                <div>
                  <div className="text-sm font-medium text-gray-700">{t('partialGroupBooking')}</div>
                  <div className="text-xs text-gray-500">{t('partialGroupBookingDesc')}</div>
                </div>
              </div>
              <Switch
                checked={partialGroupBooking}
                onChange={async () => {
                  const next = !partialGroupBooking
                  setPartialGroupBookingLocal(next)
                  const result = await setPartialGroupBooking(site.id!, next)
                  // Revert on failure — the switch must never show a policy the
                  // site isn't actually running.
                  if (result.status !== 'ok') setPartialGroupBookingLocal(!next)
                  else serverRef.current = { ...serverRef.current, partial: String(next) }
                }}
                color="primary"
              />
            </div>
          </div>
      )}

      {/* Site features */}
      <div className="mb-5">
        <h3 className="text-sm font-medium text-gray-700 mb-2">{t('siteFeatures')}</h3>
        <p className="text-xs text-gray-500 mb-3">
          {t('siteFeaturesDesc')}
        </p>
        <div className="space-y-2">
          <div className={`flex items-center justify-between rounded-lg border-2 p-3 transition-all ${
            features.includes('sunbeds')
              ? 'border-blue-300 bg-blue-50'
              : 'border-gray-200 bg-gray-50'
          }`}>
            <div className="flex items-center gap-3">
              <span className="text-xl">⛱️</span>
              <div>
                <div className="text-sm font-medium text-gray-700">{t('sunbedReservations')}</div>
                <div className="text-xs text-gray-500">{t('sunbedReservationsDesc')}</div>
              </div>
            </div>
            <Switch
              checked={features.includes('sunbeds')}
              onChange={async () => {
                const enabled = !features.includes('sunbeds')
                const result = await toggleSiteFeature(site.id!, 'sunbeds', enabled)
                if (result.status === 'ok' && result.features) {
                  setFeatures(result.features)
                }
              }}
              color="primary"
            />
          </div>
          <div className={`flex items-center justify-between rounded-lg border-2 p-3 transition-all ${
            features.includes('rentals')
              ? 'border-blue-300 bg-blue-50'
              : 'border-gray-200 bg-gray-50'
          }`}>
            <div className="flex items-center gap-3">
              <SurfingIcon className={features.includes('rentals') ? 'text-blue-600' : 'text-gray-400'} />
              <div>
                <div className="text-sm font-medium text-gray-700">{t('equipmentRental')}</div>
                <div className="text-xs text-gray-500">{t('equipmentRentalDesc')}</div>
              </div>
            </div>
            <Switch
              checked={features.includes('rentals')}
              onChange={async () => {
                const enabled = !features.includes('rentals')
                const result = await toggleSiteFeature(site.id!, 'rentals', enabled)
                if (result.status === 'ok' && result.features) {
                  setFeatures(result.features)
                }
              }}
              color="primary"
            />
          </div>
        </div>
      </div>

      {/* Layout mode */}
      <div className="mb-5">
        <h3 className="text-sm font-medium text-gray-700 mb-2">{t('layoutMode')}</h3>
        <p className="text-xs text-gray-500 mb-3">{t('layoutModeDesc')}</p>

        {layoutLocked && (
          <div className="mb-2 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-700">
            {t('layoutModeLocked')}
          </div>
        )}
        {layoutLockedReason && (
          <div className="mb-2 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-700">
            {layoutLockedReason}
          </div>
        )}

        <div className="flex flex-col sm:flex-row gap-3">
          <button
            type="button"
            disabled={layoutLocked}
            onClick={() => {
              if (layoutLocked || layoutMode === 'geo') return
              setLayoutMode('geo')
              immediateSave({ layoutMode: 'geo' })
            }}
            className={`flex-1 rounded-lg border-2 p-4 text-left transition-all ${
              layoutLocked
                ? 'border-gray-100 bg-gray-50 opacity-60 cursor-not-allowed'
                : layoutMode === 'geo'
                  ? 'border-blue-500 bg-blue-50'
                  : 'border-gray-200 bg-white hover:border-gray-300'
            }`}
          >
            <div className="font-medium text-sm mb-1">{t('layoutModeGeo')}</div>
            <p className="text-xs text-gray-500">{t('layoutModeGeoDesc')}</p>
          </button>
          <button
            type="button"
            disabled={layoutLocked}
            onClick={() => {
              if (layoutLocked || layoutMode === 'schematic') return
              setLayoutMode('schematic')
              immediateSave({
                layoutMode: 'schematic',
                layoutWidth: layoutWidth || '50',
                layoutHeight: layoutHeight || '35',
              })
            }}
            className={`flex-1 rounded-lg border-2 p-4 text-left transition-all ${
              layoutLocked
                ? 'border-gray-100 bg-gray-50 opacity-60 cursor-not-allowed'
                : layoutMode === 'schematic'
                  ? 'border-blue-500 bg-blue-50'
                  : 'border-gray-200 bg-white hover:border-gray-300'
            }`}
          >
            <div className="font-medium text-sm mb-1">{t('layoutModeSchematic')}</div>
            <p className="text-xs text-gray-500">{t('layoutModeSchematicDesc')}</p>
          </button>
        </div>

      </div>

      </div>
      </div>

      {/* Danger zone, full width, visually separated */}
      <div className="mt-6 border-t border-gray-200 pt-6">
      {/* Danger zone */}
      <div className="mb-4">
        <h3 className="text-sm font-medium text-red-600 mb-2">{t('dangerZone')}</h3>
        <div className="rounded-lg border border-red-200 p-4">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <div>
              <div className="text-sm font-medium text-gray-700">{t('deleteSite')}</div>
              <div className="text-xs text-gray-500">
                {t('deleteSiteDesc')}
              </div>
            </div>
            <Button
              variant="outlined"
              color="error"
              size="small"
              onClick={() => setDeleteDialogOpen(true)}
              sx={{ textTransform: 'none', whiteSpace: 'nowrap', ml: { xs: 0, sm: 2 }, alignSelf: { xs: 'flex-start', sm: 'auto' } }}
            >
              {t('deleteSite')}
            </Button>
          </div>
        </div>
      </div>
      </div>


      {/* Delete confirmation dialog */}
      <Dialog open={deleteDialogOpen} onClose={() => setDeleteDialogOpen(false)}>
        <DialogTitle>{t('deleteSiteTitle')}</DialogTitle>
        <DialogContent>
          <DialogContentText>
            {t('deleteSiteConfirmBody', { name })}
          </DialogContentText>
        </DialogContent>
        <DialogActions>
          <Button
            onClick={() => setDeleteDialogOpen(false)}
            disabled={deleting}
            sx={{ textTransform: 'none' }}
          >
            {t('cancel')}
          </Button>
          <Button
            color="error"
            variant="contained"
            disabled={deleting}
            onClick={async () => {
              setDeleting(true)
              await deleteSite(site.id!)
              router.push('/sites')
            }}
            sx={{ textTransform: 'none' }}
          >
            {deleting ? (
              <><CircularProgress size={16} color="inherit" sx={{ mr: 1 }} /> {t('deleting')}</>
            ) : (
              t('deletePermanently')
            )}
          </Button>
        </DialogActions>
      </Dialog>
    </div>
  )
}
