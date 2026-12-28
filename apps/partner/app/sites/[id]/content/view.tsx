'use client'

import { saveContentFields, uploadContentImage, addGalleryImage, removeGalleryImage, reorderGalleryImages, type GalleryImage } from '../content-actions'

import React, { useRef, useState, useCallback, useEffect } from 'react'
import { useTranslations, useLocale } from 'next-intl'
import Button from '@mui/material/Button'
import TextField from '@mui/material/TextField'
import Divider from '@mui/material/Divider'
import CircularProgress from '@mui/material/CircularProgress'
import ArrowBackIcon from '@mui/icons-material/ArrowBack'
import ArrowForwardIcon from '@mui/icons-material/ArrowForward'
import DeleteOutlinedIcon from '@mui/icons-material/DeleteOutlined'
import AddPhotoAlternateIcon from '@mui/icons-material/AddPhotoAlternate'
import CloudUploadIcon from '@mui/icons-material/CloudUpload'
import CloudDoneIcon from '@mui/icons-material/CloudDone'
import SyncIcon from '@mui/icons-material/Sync'
import WarningAmberIcon from '@mui/icons-material/WarningAmber'
import { useSite } from '@/app/sites/site-context'
import AmenityPicker from '@/components/AmenityPicker'
import { normalizeAmenities, type AmenityKey } from '@repo/data/site-amenities'
import { SITE_ADDRESS_COUNTRIES, SITE_ADDRESS_STREET_MAX, SITE_ADDRESS_POSTAL_CODE_MAX, SITE_ADDRESS_CITY_MAX } from '@repo/data/site-address'
import { GALLERY_MAX, GALLERY_ACCEPT, isGalleryMime, downscaleForUpload } from '@/lib/gallery'
import { reconcileFields, cancelPendingSave, listKey, fromListKey } from '@/lib/resync'

type SaveStatus = 'idle' | 'saving' | 'saved' | 'error'

type AddressFields = {
  addressStreet: string
  addressPostalCode: string
  addressCity: string
  addressCountry: string
}

const addressOf = (site: { addressStreet?: string | null; addressPostalCode?: string | null; addressCity?: string | null; addressCountry?: string | null }): AddressFields => ({
  addressStreet: site.addressStreet || '',
  addressPostalCode: site.addressPostalCode || '',
  addressCity: site.addressCity || '',
  addressCountry: site.addressCountry || '',
})

export default function Content({ initialGallery = [] }: { initialGallery?: GalleryImage[] }) {

  const { site } = useSite()
  const t = useTranslations('SiteContent')
  const locale = useLocale()
  const countryNames = React.useMemo(() => {
    const dn = new Intl.DisplayNames([locale], { type: 'region' })
    return SITE_ADDRESS_COUNTRIES
      .map(code => ({ code, name: dn.of(code) || code }))
      .sort((a, b) => a.name.localeCompare(b.name, locale))
  }, [locale])
  const fileRef = useRef<HTMLInputElement>(null)

  const [description, setDescription] = useState(site.description || '')
  const [services, setServices] = useState<string[]>(site.services || [])
  const [address, setAddress] = useState<AddressFields>(addressOf(site))
  const [gallery, setGallery] = useState<GalleryImage[]>(initialGallery)
  const [galleryBusy, setGalleryBusy] = useState<'add' | 'edit' | null>(null)
  const [galleryError, setGalleryError] = useState<string | null>(null)
  const galleryFileRef = useRef<HTMLInputElement>(null)
  const [dragging, setDragging] = useState(false)
  const [preview, setPreview] = useState<string | null>(null)
  const [uploading, setUploading] = useState(false)
  const [saveStatus, setSaveStatus] = useState<SaveStatus>('idle')

  const debounceRef = useRef<NodeJS.Timeout | null>(null)
  const savedTimerRef = useRef<NodeJS.Timeout | null>(null)

  // Server values as last known (props, a completed save, or a resync) -- see general/view.tsx.
  const serverRef = useRef({ description: site.description || '', services: listKey(site.services), ...addressOf(site) })

  const doSave = useCallback(async (overrides?: {
    description?: string
    services?: string[]
    address?: AddressFields
  }) => {
    setSaveStatus('saving')
    try {
      const result = await saveContentFields({
        id: site.id!,
        description: overrides?.description ?? description,
        services: overrides?.services ?? services,
        ...(overrides?.address ?? address),
      })
      if (result.status === 'ok') {
        serverRef.current = {
          description: overrides?.description ?? description,
          services: listKey(overrides?.services ?? services),
          ...(overrides?.address ?? address),
        }
        setSaveStatus('saved')
        if (savedTimerRef.current) clearTimeout(savedTimerRef.current)
        savedTimerRef.current = setTimeout(() => setSaveStatus('idle'), 3000)
      } else {
        setSaveStatus('error')
      }
    } catch {
      setSaveStatus('error')
    }
  }, [site.id, description, services, address])

  const doSaveRef = useRef(doSave)
  doSaveRef.current = doSave

  // Assistant Apply/Undo changes description/services server-side; the SiteProvider refetches and
  // `site` changes identity. Reset only untouched fields whose server value moved, and drop the
  // pending debounced save (it holds the stale closure), re-arming it for any kept user edits.
  useEffect(() => {
    const next = { description: site.description || '', services: listKey(site.services), ...addressOf(site) }
    const r = reconcileFields({ description, services: listKey(services), ...address }, serverRef.current, next)
    serverRef.current = next
    if (r.reset.length === 0) return
    if (cancelPendingSave(debounceRef)) {
      debounceRef.current = setTimeout(() => { void doSaveRef.current() }, 2000)
    }
    if (r.reset.includes('description')) setDescription(r.values.description)
    if (r.reset.includes('services')) setServices(fromListKey(r.values.services))
    if (r.reset.some(k => k.startsWith('address'))) {
      setAddress(a => ({
        addressStreet: r.reset.includes('addressStreet') ? r.values.addressStreet : a.addressStreet,
        addressPostalCode: r.reset.includes('addressPostalCode') ? r.values.addressPostalCode : a.addressPostalCode,
        addressCity: r.reset.includes('addressCity') ? r.values.addressCity : a.addressCity,
        addressCountry: r.reset.includes('addressCountry') ? r.values.addressCountry : a.addressCountry,
      }))
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [site])

  const scheduleSave = useCallback((overrides?: Parameters<typeof doSave>[0]) => {
    if (debounceRef.current) clearTimeout(debounceRef.current)
    debounceRef.current = setTimeout(() => doSave(overrides), 2000)
  }, [doSave])

  const immediateSave = useCallback((overrides?: Parameters<typeof doSave>[0]) => {
    if (debounceRef.current) clearTimeout(debounceRef.current)
    doSave(overrides)
  }, [doSave])

  const handleImageUpload = useCallback(async (file: File) => {
    setPreview(URL.createObjectURL(file))
    setUploading(true)
    setSaveStatus('saving')
    try {
      const fd = new FormData()
      fd.append('image', file)
      const result = await uploadContentImage(site.id!, fd)
      if (result.status === 'ok') {
        setSaveStatus('saved')
        if (savedTimerRef.current) clearTimeout(savedTimerRef.current)
        savedTimerRef.current = setTimeout(() => setSaveStatus('idle'), 3000)
      } else {
        setSaveStatus('error')
      }
    } catch {
      setSaveStatus('error')
    } finally {
      setUploading(false)
    }
  }, [site.id])

  const handleDrop = useCallback((e: React.DragEvent) => {
    e.preventDefault()
    setDragging(false)
    const file = e.dataTransfer.files?.[0]
    if (file && file.type.startsWith('image/')) {
      handleImageUpload(file)
    }
  }, [handleImageUpload])

  const handleDragOver = useCallback((e: React.DragEvent) => {
    e.preventDefault()
    setDragging(true)
  }, [])

  const handleDragLeave = useCallback((e: React.DragEvent) => {
    e.preventDefault()
    setDragging(false)
  }, [])

  const handleFileChange = useCallback((e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0]
    if (file) handleImageUpload(file)
  }, [handleImageUpload])

  const changeAddress = (patch: Partial<AddressFields>) => {
    const next = { ...address, ...patch }
    setAddress(next)
    scheduleSave({ address: next })
  }

  // Compute from current state, not inside a setState updater: the save is a side effect and an
  // updater that triggers it runs during render (React "cannot update Router while rendering").
  const toggleService = useCallback((value: AmenityKey) => {
    const next = normalizeAmenities(services.includes(value) ? services.filter(s => s !== value) : [...services, value])
    setServices(next)
    immediateSave({ services: next })
  }, [services, immediateSave])

  // Gallery actions are immediate and own their state: not part of the debounced save or the resync.
  const runGallery = async (kind: 'add' | 'edit', failure: string, call: () => Promise<{ status: string; images?: GalleryImage[] }>) => {
    setGalleryBusy(kind)
    setGalleryError(null)
    try {
      const res = await call()
      if (res.status === 'ok' && res.images) setGallery(res.images)
      else setGalleryError(failure)
    } catch {
      setGalleryError(failure)
    } finally {
      setGalleryBusy(null)
    }
  }

  const handleGalleryFile = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0]
    e.target.value = ''
    if (!file) return
    if (!isGalleryMime(file.type)) { setGalleryError(t('galleryTypeError')); return }
    void runGallery('add', t('galleryError'), async () => {
      const small = await downscaleForUpload(file)
      const fd = new FormData()
      fd.append('image', small)
      return addGalleryImage(site.id!, fd)
    })
  }

  const moveGallery = (index: number, delta: -1 | 1) => {
    const ids = gallery.map(g => g.id)
    const j = index + delta
    if (j < 0 || j >= ids.length) return
    ;[ids[index], ids[j]] = [ids[j]!, ids[index]!]
    void runGallery('edit', t('galleryReorderError'), () => reorderGalleryImages(site.id!, ids))
  }

  const displayImage = preview || site.image

  return (
    <div className="pt-2 px-4 min-[800px]:px-0">

      {/* Save status indicator */}
      <div className={`flex items-center justify-center gap-2 px-3 py-2 rounded mb-4 text-sm transition-all ${
        saveStatus === 'saving' ? 'bg-blue-50 border border-blue-200 text-blue-600' :
        saveStatus === 'saved' ? 'bg-green-50 border border-green-200 text-green-600' :
        saveStatus === 'error' ? 'bg-red-50 border border-red-200 text-red-600' :
        'bg-gray-50 border border-gray-200 text-gray-400'
      }`}>
        {saveStatus === 'saving' && <><SyncIcon fontSize="small" className="animate-spin" /> {uploading ? t('uploadingImage') : t('saving')}</>}
        {saveStatus === 'saved' && <><CloudDoneIcon fontSize="small" /> {t('allChangesSaved')}</>}
        {saveStatus === 'error' && <><WarningAmberIcon fontSize="small" /> {t('errorSaving')}</>}
        {saveStatus === 'idle' && <><CloudDoneIcon fontSize="small" /> {t('upToDate')}</>}
      </div>

      {/* Two columns from lg: photo + description left, services right.
          Source order = phone order. */}
      <div className="lg:grid lg:grid-cols-2 lg:gap-x-10 lg:items-start">
      <div className="min-w-0">

      {/* Cover photo */}
      <div className="mb-5">
        <h3 className="text-sm font-medium text-gray-700 mb-2">{t('coverPhoto')}</h3>

        {displayImage ? (
          <div
            onDrop={handleDrop}
            onDragOver={handleDragOver}
            onDragLeave={handleDragLeave}
            className={`relative rounded-lg overflow-hidden mb-2 transition-all border-2 ${
              dragging
                ? 'border-blue-400 ring-2 ring-blue-200'
                : 'border-gray-200'
            }`}
          >
            <img
              src={displayImage}
              alt="Cover"
              className={`w-full h-48 lg:h-56 object-cover transition-opacity ${uploading || dragging ? 'opacity-50' : ''}`}
            />
            {uploading && (
              <div className="absolute inset-0 flex items-center justify-center bg-black/20">
                <CircularProgress size={32} sx={{ color: 'white' }} />
              </div>
            )}
            {dragging && !uploading && (
              <div className="absolute inset-0 flex flex-col items-center justify-center bg-blue-500/20">
                <CloudUploadIcon sx={{ fontSize: 36 }} className="text-blue-500" />
                <p className="text-sm font-medium text-blue-600 mt-1">{t('dropToReplace')}</p>
              </div>
            )}
            {/* Touch screens have no hover: below sm the Replace button sits in the corner, always visible. */}
            <div className={`absolute inset-0 bg-black/0 sm:hover:bg-black/30 transition-all flex items-end sm:items-center justify-end sm:justify-center p-2 sm:p-0 opacity-100 sm:opacity-0 sm:hover:opacity-100 ${uploading || dragging ? 'pointer-events-none' : ''}`}>
              <Button
                variant="contained"
                size="small"
                component="label"
                sx={{ textTransform: 'none', bgcolor: 'white', color: 'gray', '&:hover': { bgcolor: 'gray.100' } }}
              >
                {t('replace')}
                <input
                  ref={fileRef}
                  type="file"
                  hidden
                  accept="image/*"
                  onChange={handleFileChange}
                />
              </Button>
            </div>
          </div>
        ) : (
          <div
            onDrop={handleDrop}
            onDragOver={handleDragOver}
            onDragLeave={handleDragLeave}
            onClick={() => fileRef.current?.click()}
            className={`relative rounded-lg border-2 border-dashed p-6 sm:p-8 text-center cursor-pointer transition-all ${
              dragging
                ? 'border-blue-400 bg-blue-50'
                : 'border-gray-300 bg-gray-50 hover:border-gray-400 hover:bg-gray-100'
            }`}
          >
            <CloudUploadIcon
              sx={{ fontSize: 40 }}
              className={dragging ? 'text-blue-400' : 'text-gray-300'}
            />
            <p className={`text-sm mt-2 ${dragging ? 'text-blue-600' : 'text-gray-500'}`}>
              {dragging ? t('dropHere') : t('dragAndDrop')}
            </p>
            <p className="text-xs text-gray-400 mt-1">
              {t('imageSize')}
            </p>
            <input
              ref={fileRef}
              type="file"
              hidden
              accept="image/*"
              onChange={handleFileChange}
            />
          </div>
        )}
      </div>

      <Divider sx={{ mb: 3 }} />

      {/* More photos (gallery) */}
      <div className="mb-5">
        <div className="flex items-baseline justify-between gap-2 mb-1">
          <h3 className="text-sm font-medium text-gray-700">{t('galleryTitle')}</h3>
          <span className="text-xs text-gray-500">{t('galleryCount', { count: gallery.length, max: GALLERY_MAX })}</span>
        </div>
        <p className="text-xs text-gray-500 mb-3">{t('galleryDesc', { max: GALLERY_MAX })}</p>

        {gallery.length === 0 && <p className="text-sm text-gray-400 mb-3">{t('galleryEmpty')}</p>}
        {gallery.length > 0 && (
          <ul className="grid grid-cols-2 sm:grid-cols-3 gap-3 mb-3">
            {gallery.map((img, i) => (
              <li key={img.id} className="rounded-lg border border-gray-200 overflow-hidden bg-white">
                <img src={img.url} alt={t('galleryPhotoAlt', { n: i + 1 })} className="w-full h-24 object-cover" />
                <div className="flex items-center justify-between px-1 py-1">
                  <button
                    type="button"
                    aria-label={t('galleryMoveLeft', { n: i + 1 })}
                    disabled={i === 0 || galleryBusy !== null}
                    onClick={() => moveGallery(i, -1)}
                    className="p-1 rounded text-gray-600 hover:bg-gray-100 disabled:opacity-30 disabled:cursor-not-allowed"
                  >
                    <ArrowBackIcon fontSize="small" />
                  </button>
                  <button
                    type="button"
                    aria-label={t('galleryDelete', { n: i + 1 })}
                    disabled={galleryBusy !== null}
                    onClick={() => void runGallery('edit', t('galleryDeleteError'), () => removeGalleryImage(site.id!, img.id))}
                    className="p-1 rounded text-red-600 hover:bg-red-50 disabled:opacity-30 disabled:cursor-not-allowed"
                  >
                    <DeleteOutlinedIcon fontSize="small" />
                  </button>
                  <button
                    type="button"
                    aria-label={t('galleryMoveRight', { n: i + 1 })}
                    disabled={i === gallery.length - 1 || galleryBusy !== null}
                    onClick={() => moveGallery(i, 1)}
                    className="p-1 rounded text-gray-600 hover:bg-gray-100 disabled:opacity-30 disabled:cursor-not-allowed"
                  >
                    <ArrowForwardIcon fontSize="small" />
                  </button>
                </div>
              </li>
            ))}
          </ul>
        )}

        {galleryError && (
          <div role="alert" className="flex items-center gap-2 px-3 py-2 rounded mb-3 text-sm bg-red-50 border border-red-200 text-red-600">
            <WarningAmberIcon fontSize="small" /> {galleryError}
          </div>
        )}
        {galleryBusy === 'add' && (
          <div role="status" className="flex items-center gap-2 px-3 py-2 rounded mb-3 text-sm bg-blue-50 border border-blue-200 text-blue-600">
            <SyncIcon fontSize="small" className="animate-spin" /> {t('galleryUploading')}
          </div>
        )}

        {gallery.length >= GALLERY_MAX ? (
          <p className="text-xs text-gray-500">{t('galleryLimit', { max: GALLERY_MAX })}</p>
        ) : (
          <>
            <Button
              variant="outlined"
              size="small"
              startIcon={<AddPhotoAlternateIcon />}
              disabled={galleryBusy !== null}
              onClick={() => galleryFileRef.current?.click()}
              sx={{ textTransform: 'none' }}
            >
              {t('galleryAdd')}
            </Button>
            <input ref={galleryFileRef} type="file" hidden accept={GALLERY_ACCEPT} onChange={handleGalleryFile} />
          </>
        )}
      </div>

      <Divider sx={{ mb: 3 }} />

      {/* Description */}
      <div className="mb-5">
        <h3 className="text-sm font-medium text-gray-700 mb-2">{t('description')}</h3>
        <TextField
          fullWidth
          multiline
          minRows={3}
          value={description}
          onChange={e => {
            setDescription(e.target.value)
            scheduleSave({ description: e.target.value })
          }}
          placeholder="Tell your customers what makes this beach special…"
          helperText="Shown on the booking page. A few sentences work best."
        />
      </div>

      </div>
      <div className="min-w-0">

      <Divider sx={{ mb: 3, display: { lg: 'none' } }} />

      {/* Services */}
      <div className="mb-5">
        <h3 className="text-sm font-medium text-gray-700 mb-1">{t('onSiteServices')}</h3>
        <p className="text-xs text-gray-500 mb-3">
          {t('onSiteServicesDesc')}
        </p>
        <AmenityPicker selected={services} onToggle={toggleService} />
      </div>

      <Divider sx={{ mb: 3 }} />

      {/* Address */}
      <div className="mb-5">
        <h3 className="text-sm font-medium text-gray-700 mb-1">{t('addressTitle')}</h3>
        <p className="text-xs text-gray-500 mb-3">{t('addressDesc')}</p>
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <div className="sm:col-span-2">
            <TextField
              fullWidth
              size="small"
              label={t('addressStreet')}
              value={address.addressStreet}
              slotProps={{ htmlInput: { maxLength: SITE_ADDRESS_STREET_MAX, autoComplete: 'off' } }}
              onChange={e => changeAddress({ addressStreet: e.target.value })}
            />
          </div>
          <TextField
            fullWidth
            size="small"
            label={t('addressPostalCode')}
            value={address.addressPostalCode}
            slotProps={{ htmlInput: { maxLength: SITE_ADDRESS_POSTAL_CODE_MAX, autoComplete: 'off' } }}
            onChange={e => changeAddress({ addressPostalCode: e.target.value })}
          />
          <TextField
            fullWidth
            size="small"
            label={t('addressCity')}
            value={address.addressCity}
            slotProps={{ htmlInput: { maxLength: SITE_ADDRESS_CITY_MAX, autoComplete: 'off' } }}
            onChange={e => changeAddress({ addressCity: e.target.value })}
          />
          <div className="sm:col-span-2">
            <TextField
              select
              fullWidth
              size="small"
              label={t('addressCountry')}
              value={address.addressCountry}
              slotProps={{ select: { native: true }, inputLabel: { shrink: true } }}
              onChange={e => changeAddress({ addressCountry: e.target.value })}
            >
              <option value="">{t('addressCountryPlaceholder')}</option>
              {countryNames.map(c => <option key={c.code} value={c.code}>{c.name}</option>)}
            </TextField>
          </div>
        </div>
      </div>
      </div>
      </div>
    </div>
  )
}
