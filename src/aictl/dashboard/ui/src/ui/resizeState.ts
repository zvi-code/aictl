/**
 * The size a reader gave a resizable box along one axis, in px, and how it is kept per browser.
 * Pure, so every rule is tested alone; Resizable.tsx applies it. No size is the box's default size.
 */

export interface SizeBounds { min: number; max: number }

/** The size within its bounds, whole px. When the room is smaller than the minimum, the room wins. */
export const clampSize = (value: number, bounds: SizeBounds) =>
  Math.round(Math.max(Math.min(bounds.min, bounds.max), Math.min(bounds.max, value)))

/** The stored size; anything not a positive number is no size, never trusted. */
export function readSize(storage: Pick<Storage, 'getItem'> | undefined, key: string): number | undefined {
  try {
    const raw = storage?.getItem(key)
    const size = raw == null || raw === '' ? NaN : Number(raw)
    return Number.isFinite(size) && size > 0 ? size : undefined
  } catch {
    return undefined
  }
}

export function writeSize(storage: Pick<Storage, 'setItem' | 'removeItem'> | undefined, key: string, size: number | undefined) {
  try {
    if (size == null) storage?.removeItem(key)
    else storage?.setItem(key, String(size))
  } catch { /* a per-viewer convenience: the size still works for the open page */ }
}
