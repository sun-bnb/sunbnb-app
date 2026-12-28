import { describe, it, expect } from 'vitest'
import { shouldShowGoogleRating } from './googleRatingGate'

describe('shouldShowGoogleRating', () => {
  it('shows for a valid place id on the standard page', () => {
    expect(shouldShowGoogleRating('ChIJN1t_tDeuEmsRUsoyG83frY4', false)).toBe(true)
  })
  it('hides on branded pages', () => {
    expect(shouldShowGoogleRating('ChIJN1t_tDeuEmsRUsoyG83frY4', true)).toBe(false)
  })
  it('hides for missing or malformed ids', () => {
    expect(shouldShowGoogleRating(null, false)).toBe(false)
    expect(shouldShowGoogleRating(undefined, false)).toBe(false)
    expect(shouldShowGoogleRating('', false)).toBe(false)
    expect(shouldShowGoogleRating('bad id<script>', false)).toBe(false)
  })
})
