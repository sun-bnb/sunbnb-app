'use client'

import { useTranslations } from 'next-intl'
import CheckCircleOutlineIcon from '@mui/icons-material/CheckCircleOutlined'
import type { AmenityKey } from '@repo/data/site-amenities'
import { AMENITY_ICONS } from '@/lib/amenity-icons'
import { AMENITY_GROUPS } from '@/lib/amenity-groups'

/** Grouped toggle chips for the venue amenities (Content tab + create wizard). */
export default function AmenityPicker({ selected, onToggle }: { selected: readonly string[]; onToggle: (key: AmenityKey) => void }) {
  const t = useTranslations('SiteContent')
  return (
    <div className="space-y-4">
      {AMENITY_GROUPS.map(group => (
        <div key={group.id} role="group" aria-label={t(`amenityGroups.${group.id}`)}>
          <div className="text-xs font-medium text-gray-500 mb-2">{t(`amenityGroups.${group.id}`)}</div>
          <div className="flex flex-wrap gap-2">
            {group.keys.map(key => {
              const on = selected.includes(key)
              const Icon = AMENITY_ICONS[key]
              return (
                <button
                  key={key}
                  type="button"
                  aria-pressed={on}
                  onClick={() => onToggle(key)}
                  className={`flex items-center gap-2 rounded-lg border-2 px-3 py-2 text-sm font-medium transition-all ${
                    on ? 'border-blue-500 bg-blue-50 text-blue-700' : 'border-gray-200 bg-white text-gray-700 hover:border-gray-300'
                  }`}
                >
                  <Icon fontSize="small" className={on ? 'text-blue-600' : 'text-gray-400'} />
                  {t(`amenities.${key}`)}
                  {on && <CheckCircleOutlineIcon fontSize="small" className="text-blue-500" />}
                </button>
              )
            })}
          </div>
        </div>
      ))}
    </div>
  )
}
