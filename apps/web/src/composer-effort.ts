import { useCallback, useState } from 'react'
import {
  isPromptEffort,
  resolveComposerEffortState,
  type ComposerEffortState,
  type EffortLevel,
} from '@morehelm/shared'

export { resolveComposerEffortState, type ComposerEffortState }

export const COMPOSER_EFFORT_STORAGE_KEY = 'morehelm.composerEffort'

/** Read the persisted composer reasoning effort, accepting legacy `low|medium|high` and all 7 levels. */
export function readStoredEffort(
  fallback: EffortLevel = 'medium',
  store: Storage | null = typeof localStorage === 'undefined' ? null : localStorage,
): EffortLevel {
  if (!store) return fallback
  try {
    const raw = store.getItem(COMPOSER_EFFORT_STORAGE_KEY)
    return isPromptEffort(raw) ? raw : fallback
  } catch {
    return fallback
  }
}

/** Persist the user's chosen reasoning effort safely. */
export function writeStoredEffort(
  effort: EffortLevel,
  store: Storage | null = typeof localStorage === 'undefined' ? null : localStorage,
): void {
  if (!store) return
  try {
    store.setItem(COMPOSER_EFFORT_STORAGE_KEY, effort)
  } catch {
    /* storage unavailable or quota exceeded */
  }
}

/** Persisted reasoning effort state shared across new chats and active chats. */
export function usePersistedEffort(
  initial?: EffortLevel,
): [EffortLevel, (next: EffortLevel) => void] {
  const [effort, setEffortState] = useState<EffortLevel>(() =>
    initial ?? readStoredEffort('medium'),
  )
  const setEffort = useCallback((next: EffortLevel) => {
    setEffortState(next)
    writeStoredEffort(next)
  }, [])
  return [effort, setEffort]
}
