/** Which shells a terminal pane has open. */
export interface TerminalTabList {
  ids: number[]
  active: number
}

/** Each is a live shell on the device, so there is a ceiling. */
export const MAX_TERMINALS = 8

export function addTerminal(tabs: TerminalTabList): TerminalTabList {
  if (tabs.ids.length >= MAX_TERMINALS) return tabs
  const id = Math.max(...tabs.ids) + 1
  return { ids: [...tabs.ids, id], active: id }
}

export function closeTerminal(tabs: TerminalTabList, id: number): TerminalTabList {
  if (tabs.ids.length < 2) return tabs
  const index = tabs.ids.indexOf(id)
  const ids = tabs.ids.filter((other) => other !== id)
  return { ids, active: tabs.active === id ? ids[Math.min(index, ids.length - 1)]! : tabs.active }
}
