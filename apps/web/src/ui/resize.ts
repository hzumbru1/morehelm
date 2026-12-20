/**
 * Pure clamping and persistence helpers for resizable split panes.
 * Kept framework-free so Node unit tests can exercise bounds and storage
 * resilience directly without a DOM harness.
 */

export function clampPaneWidth(
  value: number,
  minWidth: number,
  maxWidth: number,
  viewportCap?: number,
): number {
  const safeMin = Math.max(0, Math.round(minWidth))
  const rawMax = Math.max(safeMin, Math.round(maxWidth))
  const effectiveMax =
    typeof viewportCap === 'number' && Number.isFinite(viewportCap)
      ? Math.max(safeMin, Math.min(rawMax, Math.round(viewportCap)))
      : rawMax
  if (!Number.isFinite(value)) return safeMin
  return Math.min(effectiveMax, Math.max(safeMin, Math.round(value)))
}

export function readStoredPaneWidth(
  storageKey: string,
  defaultWidth: number,
  minWidth: number,
  maxWidth: number,
  storage?: Pick<Storage, 'getItem'> | null,
): number {
  const fallback = clampPaneWidth(defaultWidth, minWidth, maxWidth)
  try {
    const store = storage === undefined ? globalThis.window?.localStorage : storage
    const raw = store?.getItem(storageKey)
    if (!raw) return fallback
    const parsed = Number(raw)
    if (!Number.isFinite(parsed)) return fallback
    return clampPaneWidth(parsed, minWidth, maxWidth)
  } catch {
    return fallback
  }
}

export function writeStoredPaneWidth(
  storageKey: string,
  width: number,
  storage?: Pick<Storage, 'setItem'> | null,
): void {
  try {
    const store = storage === undefined ? globalThis.window?.localStorage : storage
    store?.setItem(storageKey, String(Math.round(width)))
  } catch {
    // Private browsing or quota errors must never break resizing.
  }
}
