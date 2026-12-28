import type { ComponentType } from 'react'
import type { SvgIconProps } from '@mui/material/SvgIcon'
import RestaurantIcon from '@mui/icons-material/Restaurant'
import TableRestaurantIcon from '@mui/icons-material/TableRestaurant'
import WcIcon from '@mui/icons-material/Wc'
import SurfingIcon from '@mui/icons-material/Surfing'
import LocalBarIcon from '@mui/icons-material/LocalBar'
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
import { type AmenityKey, compactAmenityKeys } from '@/app/(app)/sites/venue-content'

/**
 * Icon + `SiteView` message key for every amenity (track 037 P3b). Both are
 * `Record<AmenityKey, …>`, so adding a key to `@repo/data/site-amenities`
 * fails the build until it has an icon and a label.
 */
export const AMENITY_ICON: Record<AmenityKey, ComponentType<SvgIconProps>> = {
  wc: WcIcon,
  food: RestaurantIcon,
  drinks: LocalBarIcon,
  rental: SurfingIcon,
  restaurant: TableRestaurantIcon,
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

export const AMENITY_LABEL_KEY = {
  wc: 'venueAmenityWc',
  food: 'venueAmenityFood',
  drinks: 'venueAmenityDrinks',
  rental: 'venueAmenityRental',
  restaurant: 'venueAmenityRestaurant',
  bar: 'venueAmenityBar',
  showers: 'venueAmenityShowers',
  changing_rooms: 'venueAmenityChangingRooms',
  wifi: 'venueAmenityWifi',
  parking: 'venueAmenityParking',
  accessible: 'venueAmenityAccessible',
  lifeguard: 'venueAmenityLifeguard',
  kids_area: 'venueAmenityKidsArea',
  pool: 'venueAmenityPool',
  music: 'venueAmenityMusic',
  massage: 'venueAmenityMassage',
  towels: 'venueAmenityTowels',
} as const satisfies Record<AmenityKey, string>

/** The icons the compact renderers draw: known keys only, at most four. */
export function CompactAmenityIcons({
  services,
  fontSize,
  wrap,
}: {
  services: readonly string[] | null | undefined
  fontSize?: SvgIconProps['fontSize']
  wrap: (key: AmenityKey, icon: React.ReactElement) => React.ReactElement
}) {
  return <>{compactAmenityKeys(services).map(k => {
    const Icon = AMENITY_ICON[k]
    return wrap(k, <Icon fontSize={fontSize} />)
  })}</>
}
