/** Venue gallery constants + the browser-side downscale (track 037 P3b). Client-safe: no server imports. */
export const GALLERY_MAX = 12
export const GALLERY_ACCEPT = 'image/jpeg,image/png,image/webp'
export const GALLERY_MAX_EDGE = 2400

export function isGalleryMime(mime: string): boolean {
  return GALLERY_ACCEPT.split(',').includes(mime)
}

/** Longest-edge scale factor: never enlarges. */
export function downscaleFactor(width: number, height: number, maxEdge = GALLERY_MAX_EDGE): number {
  const longest = Math.max(width, height)
  return longest > maxEdge ? maxEdge / longest : 1
}

/**
 * Re-encode a photo in the browser (long edge capped, JPEG) so a 5-12 MB phone photo posts as ~1 MB and
 * fits the server-action body limit. `createImageBitmap` honours EXIF orientation. The server still
 * orients/caps/strips (`processPlacedImage`); this only cuts what travels.
 */
export async function downscaleForUpload(file: File, maxEdge = GALLERY_MAX_EDGE): Promise<File> {
  const bitmap = await createImageBitmap(file, { imageOrientation: 'from-image' })
  try {
    const f = downscaleFactor(bitmap.width, bitmap.height, maxEdge)
    const canvas = document.createElement('canvas')
    canvas.width = Math.max(1, Math.round(bitmap.width * f))
    canvas.height = Math.max(1, Math.round(bitmap.height * f))
    const ctx = canvas.getContext('2d')
    if (!ctx) throw new Error('canvas unavailable')
    ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height)
    const blob = await new Promise<Blob | null>(resolve => canvas.toBlob(resolve, 'image/jpeg', 0.85))
    if (!blob) throw new Error('encode failed')
    return new File([blob], file.name.replace(/\.[^.]+$/, '') + '.jpg', { type: 'image/jpeg' })
  } finally {
    bitmap.close()
  }
}
