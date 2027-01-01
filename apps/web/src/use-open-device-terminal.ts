import { useEffect, useEffectEvent, useRef } from 'react'
import type { Conversation, Device } from '@morehelm/shared'
import { createConversation, errorMessage } from './api.js'
import {
  OPEN_DEVICE_TERMINAL_EVENT,
  consumePendingTerminalLaunch,
  parseOpenDeviceTerminalDetail,
  queuePendingTerminalLaunch,
  subscribePendingTerminalLaunch,
} from './device-terminal-event.js'

interface AppOpenDeviceTerminalOptions {
  enabled: boolean
  runnableDevices: Device[]
  conversations: Conversation[]
  selectedConversation: Conversation | null
  onSelectConversation: (conversation: Conversation) => void
  onCreatedConversation: (conversation: Conversation) => void
  onCloseSettings: () => void
  onError: (message: string) => void
}

/**
 * Listen for `morehelm:open-device-terminal` in the app shell:
 * switch to (or create) a conversation on that device, close Settings, and
 * queue the allowlisted `opencode` command for the device's Terminal pane.
 */
export function useAppOpenDeviceTerminal(options: AppOpenDeviceTerminalOptions): void {
  const busyRef = useRef(false)

  const handleEvent = useEffectEvent((event: Event) => {
    if (!options.enabled) return
    const detail = parseOpenDeviceTerminalDetail((event as CustomEvent<unknown>).detail)
    if (!detail) return
    const targetDevice = options.runnableDevices.find(
      (device) => device.id === detail.deviceId && device.capabilities.terminal === true,
    )
    if (!targetDevice) return
    event.preventDefault()

    const existing =
      options.selectedConversation?.deviceId === targetDevice.id &&
      !options.selectedConversation.archivedAt &&
      !options.selectedConversation.sharedWithMe
        ? options.selectedConversation
        : options.conversations.find(
            (conv) =>
              conv.deviceId === targetDevice.id && !conv.archivedAt && !conv.sharedWithMe,
          )

    if (existing) {
      queuePendingTerminalLaunch(detail)
      options.onSelectConversation(existing)
      options.onCloseSettings()
      return
    }

    if (busyRef.current) return
    busyRef.current = true
    options.onError('')
    void (async () => {
      try {
        const created = await createConversation({ deviceId: targetDevice.id, harness: 'opencode' })
        queuePendingTerminalLaunch(detail)
        options.onCreatedConversation(created)
        options.onCloseSettings()
      } catch (err: unknown) {
        options.onError(errorMessage(err))
      } finally {
        busyRef.current = false
      }
    })()
  })

  useEffect(() => {
    window.addEventListener(OPEN_DEVICE_TERMINAL_EVENT, handleEvent)
    return () => window.removeEventListener(OPEN_DEVICE_TERMINAL_EVENT, handleEvent)
  }, [])
}

/**
 * Consume any queued `opencode` terminal launch for the active chat's device
 * and hand it off to Chat's existing `commandTerms` + `openWorkspaceTab('terminal')`.
 */
export function useChatPendingTerminalLaunch(
  deviceId: string | undefined,
  terminalAvailable: boolean,
  onLaunch: (command: 'opencode') => void,
): void {
  const handleLaunch = useEffectEvent(() => {
    if (!deviceId || !terminalAvailable) return
    const launch = consumePendingTerminalLaunch(deviceId)
    if (launch) onLaunch(launch.command)
  })

  useEffect(() => {
    handleLaunch()
    return subscribePendingTerminalLaunch(handleLaunch)
  }, [deviceId, terminalAvailable])
}
