import type { ElementType } from 'react'
import type { AmenityKey } from '@repo/data/site-amenities'
import { AMENITY_KEYS } from '@repo/data/site-amenities'
import WcIcon from '@mui/icons-material/Wc'
import RestaurantIcon from '@mui/icons-material/Restaurant'
import LocalBarIcon from '@mui/icons-material/LocalBar'
import SurfingIcon from '@mui/icons-material/Surfing'
import RestaurantMenuIcon from '@mui/icons-material/RestaurantMenu'
import SportsBarIcon from '@mui/icons-material/SportsBar'
import ShowerIcon from '@mui/icons-material/Shower'
import CheckroomIcon from '@mui/icons-material/Checkroom'
import WifiIcon from '@mui/icons-material/Wifi'
import LocalParkingIcon from '@mui/icons-material/LocalParking'
import AccessibleIcon from '@mui/icons-material/Accessible'
import HealthAndSafetyIcon from '@mui/icons-material/HealthAndSafety'
import ChildFriendlyIcon from '@mui/icons-material/ChildFriendly'
import PoolIcon from '@mui/icons-material/Pool'
import MusicNoteIcon from '@mui/icons-material/MusicNote'
import SpaIcon from '@mui/icons-material/Spa'
import DryIcon from '@mui/icons-material/Dry'

/** One icon per amenity key; `Record` makes a new key in `@repo/data/site-amenities` a compile error here. */
export const AMENITY_ICONS: Record<AmenityKey, ElementType> = {
  wc: WcIcon,
  food: RestaurantIcon,
  drinks: LocalBarIcon,
  rental: SurfingIcon,
  restaurant: RestaurantMenuIcon,
  bar: SportsBarIcon,
  showers: ShowerIcon,
  changing_rooms: CheckroomIcon,
  wifi: WifiIcon,
  parking: LocalParkingIcon,
  accessible: AccessibleIcon,
  lifeguard: HealthAndSafetyIcon,
  kids_area: ChildFriendlyIcon,
  pool: PoolIcon,
  music: MusicNoteIcon,
  massage: SpaIcon,
  towels: DryIcon,
}

/** Compact preview/header strip: at most `max` KNOWN keys, canonical order, unknown stored values skipped. */
export function compactAmenities(services: readonly string[] | null | undefined, max = 4): AmenityKey[] {
  const present = new Set(services ?? [])
  return AMENITY_KEYS.filter(k => present.has(k)).slice(0, max)
}
