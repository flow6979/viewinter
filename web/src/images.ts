// Turns a pasted / dropped / picked image into a small Markdown image that lives inside the note itself.
// Notes are saved as one text document per article (localStorage or a Firestore doc capped at ~200 KB),
// so there is no file store: the image is downscaled and re-encoded, then embedded as a data URL. Keeping
// the longest side ~1200 px at WebP/JPEG quality lands most screenshots in tens of KB, which fits.

const MAX_DIM = 1200
const QUALITY = 0.82

/** Rough ceiling for one note's text so a Firestore note document stays under its size limit. */
export const MAX_NOTE_CHARS = 170000

export const isImageFile = (f: File | null | undefined): f is File => !!f && f.type.startsWith('image/')

/** Pull image files out of a paste/drop (clipboard items or a FileList). */
export function imageFilesFrom(data: DataTransfer | null): File[] {
  if (!data) return []
  const items = [...data.items].filter((i) => i.kind === 'file').map((i) => i.getAsFile())
  const files = items.length ? items : [...data.files]
  return files.filter(isImageFile)
}

/** A downscaled, re-encoded Markdown image (surrounded by blank lines so it sits on its own). */
export async function imageToMarkdown(file: File): Promise<string> {
  const url = await downscale(file)
  return `\n\n![${file.name ? file.name.replace(/[[\]]/g, '') : 'image'}](${url})\n\n`
}

async function downscale(file: File): Promise<string> {
  const bitmap = await createImageBitmap(file)
  const scale = Math.min(1, MAX_DIM / Math.max(bitmap.width, bitmap.height))
  const w = Math.max(1, Math.round(bitmap.width * scale))
  const h = Math.max(1, Math.round(bitmap.height * scale))
  const canvas = document.createElement('canvas')
  canvas.width = w
  canvas.height = h
  const ctx = canvas.getContext('2d')
  if (!ctx) {
    bitmap.close?.()
    throw new Error('no 2d context')
  }
  ctx.drawImage(bitmap, 0, 0, w, h)
  bitmap.close?.()
  // Prefer WebP (smallest); fall back to JPEG, then PNG, if the browser won't encode it.
  for (const type of ['image/webp', 'image/jpeg'] as const) {
    const out = canvas.toDataURL(type, QUALITY)
    if (out.startsWith(`data:${type}`)) return out
  }
  return canvas.toDataURL()
}
