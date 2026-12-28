/* eslint-disable no-unused-vars */
// JSX typings for the Google Places UI Kit web components (track 037).
import type * as React from 'react'

type GmpProps = React.DetailedHTMLProps<React.HTMLAttributes<HTMLElement>, HTMLElement>

declare module 'react' {
  namespace JSX {
    interface IntrinsicElements {
      'gmp-place-details-compact': GmpProps & { orientation?: 'horizontal' | 'vertical' }
      'gmp-place-details-place-request': GmpProps & { place?: string }
      'gmp-place-rating': GmpProps
      'gmp-place-attribution': GmpProps & {
        'light-scheme-color'?: string
        'dark-scheme-color'?: string
      }
    }
  }
}
