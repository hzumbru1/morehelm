import { useEffect, useId, useRef, useState } from 'react'
import type { ChangeEvent, DragEvent } from 'react'
import { Banner, Button, Tag } from '../ui/index.js'

export const DEFAULT_MCPB_MAX_BYTES = 25 * 1024 * 1024

export interface McpbDropzoneProps {
  disabled?: boolean
  busy?: boolean
  maxBytes?: number
  onFileSelected: (file: File) => void
  error?: string
}

function formatSizeLimit(bytes: number): string {
  const mib = 1024 * 1024
  if (bytes >= mib && bytes % mib === 0) {
    return `${bytes / mib} MiB`
  }
  if (bytes >= mib) {
    return `${(bytes / mib).toFixed(1)} MiB`
  }
  if (bytes >= 1024) {
    return `${(bytes / 1024).toFixed(1)} KiB`
  }
  return `${bytes} B`
}

function hasSupportedExtension(fileName: string): boolean {
  const lower = fileName.trim().toLowerCase()
  return lower.endsWith('.mcpb') || lower.endsWith('.json')
}

/**
 * Compact drag-and-drop and keyboard-accessible file picker bar for `.mcpb`
 * extension bundles (up to 25 MiB by default) or `manifest.json` files.
 */
export function McpbDropzone({
  disabled = false,
  busy = false,
  maxBytes = DEFAULT_MCPB_MAX_BYTES,
  onFileSelected,
  error,
}: McpbDropzoneProps) {
  const inputId = useId()
  const hintId = useId()
  const fileInputRef = useRef<HTMLInputElement | null>(null)
  const dragDepthRef = useRef(0)
  const [isDragging, setIsDragging] = useState(false)
  const [validationError, setValidationError] = useState('')

  const inactive = disabled || busy

  useEffect(() => {
    if (inactive) {
      dragDepthRef.current = 0
      setIsDragging(false)
    }
  }, [inactive])

  // Clear stale client validation error when a fresh external error arrives.
  useEffect(() => {
    if (error) {
      setValidationError('')
    }
  }, [error])

  function validateAndDeliver(files: readonly File[]) {
    if (inactive) return
    if (files.length === 0) {
      setValidationError('Drop a .mcpb bundle or manifest.json file to upload.')
      return
    }
    if (files.length > 1) {
      setValidationError('Select one .mcpb bundle or manifest.json file at a time.')
      return
    }
    const file = files[0]!
    if (!hasSupportedExtension(file.name)) {
      setValidationError(
        `Unsupported file "${file.name}". Only .mcpb extension bundles and .json manifests are accepted.`,
      )
      return
    }
    if (file.size === 0) {
      setValidationError(`"${file.name}" is empty. Choose a valid .mcpb or .json file.`)
      return
    }
    if (file.size > maxBytes) {
      setValidationError(
        `"${file.name}" (${formatSizeLimit(file.size)}) exceeds the ${formatSizeLimit(maxBytes)} upload limit.`,
      )
      return
    }
    setValidationError('')
    onFileSelected(file)
  }

  function handleFileChange(event: ChangeEvent<HTMLInputElement>) {
    const files = Array.from(event.target.files ?? [])
    // Reset value so picking the same file again still triggers onChange.
    event.target.value = ''
    if (files.length === 0) return
    validateAndDeliver(files)
  }

  function handleDragEnter(event: DragEvent<HTMLDivElement>) {
    event.preventDefault()
    event.stopPropagation()
    if (inactive) return
    dragDepthRef.current += 1
    setIsDragging(true)
  }

  function handleDragOver(event: DragEvent<HTMLDivElement>) {
    event.preventDefault()
    event.stopPropagation()
    if (inactive) {
      event.dataTransfer.dropEffect = 'none'
      return
    }
    event.dataTransfer.dropEffect = 'copy'
    if (!isDragging) {
      setIsDragging(true)
    }
  }

  function handleDragLeave(event: DragEvent<HTMLDivElement>) {
    event.preventDefault()
    event.stopPropagation()
    const related = event.relatedTarget as Node | null
    if (!related || !event.currentTarget.contains(related)) {
      dragDepthRef.current = 0
      setIsDragging(false)
      return
    }
    dragDepthRef.current = Math.max(0, dragDepthRef.current - 1)
    if (dragDepthRef.current === 0) {
      setIsDragging(false)
    }
  }

  function handleDrop(event: DragEvent<HTMLDivElement>) {
    event.preventDefault()
    event.stopPropagation()
    dragDepthRef.current = 0
    setIsDragging(false)
    if (inactive) return
    const files = Array.from(event.dataTransfer.files ?? [])
    validateAndDeliver(files)
  }

  function handleTriggerClick() {
    if (inactive) return
    fileInputRef.current?.click()
  }

  const displayedError = validationError || error || ''
  const dragActive = isDragging && !inactive
  const dropzoneClasses = [
    'mcpb-dropzone',
    dragActive ? 'mcpb-dropzone-active' : '',
    inactive ? 'mcpb-dropzone-disabled' : '',
  ]
    .filter(Boolean)
    .join(' ')

  return (
    <div className="settings-stack-sm">
      <div
        className={dropzoneClasses}
        role="region"
        aria-label="Upload .mcpb bundle or manifest.json"
        aria-busy={busy || undefined}
        onDragEnter={handleDragEnter}
        onDragOver={handleDragOver}
        onDragLeave={handleDragLeave}
        onDrop={handleDrop}
      >
        <input
          ref={fileInputRef}
          id={inputId}
          type="file"
          accept=".mcpb,.json,application/json"
          className="sr-only"
          disabled={inactive}
          tabIndex={-1}
          aria-describedby={hintId}
          onChange={handleFileChange}
        />

        <div className="mcpb-dropzone-lead">
          <div className="mcpb-dropzone-icon" aria-hidden="true">
            <svg width="16" height="16" viewBox="0 0 16 16" fill="none">
              <path
                d="M8 10.5V2.75M8 2.75L4.75 6M8 2.75L11.25 6M2.5 11.25V12.75C2.5 13.0261 2.72386 13.25 3 13.25H13C13.2761 13.25 13.5 13.0261 13.5 12.75V11.25"
                stroke="currentColor"
                strokeWidth="1.4"
                strokeLinecap="square"
                strokeLinejoin="miter"
              />
            </svg>
          </div>
          <div className="mcpb-dropzone-copy">
            <div className="settings-item-title-row">
              <span className="mcpb-dropzone-title">
                {dragActive
                  ? 'Drop bundle to inspect'
                  : busy
                    ? 'Inspecting bundle…'
                    : 'Upload .mcpb bundle or manifest.json'}
              </span>
              <Tag tone="neutral">.mcpb / .json</Tag>
              <Tag tone="neutral">Up to {formatSizeLimit(maxBytes)}</Tag>
            </div>
            <span id={hintId} className="muted small">
              Drag and drop a file here or choose one from disk. Bundles are validated before
              approval and never executed on upload.
            </span>
          </div>
        </div>

        <div className="mcpb-dropzone-actions">
          <Button
            variant="secondary"
            size="sm"
            disabled={inactive}
            aria-describedby={hintId}
            onClick={handleTriggerClick}
          >
            {busy ? 'Inspecting…' : 'Choose file'}
          </Button>
        </div>
      </div>

      {displayedError ? (
        <Banner
          tone="danger"
          action={
            validationError ? (
              <Button variant="ghost" size="sm" onClick={() => setValidationError('')}>
                Dismiss
              </Button>
            ) : undefined
          }
        >
          {displayedError}
        </Banner>
      ) : null}
    </div>
  )
}
