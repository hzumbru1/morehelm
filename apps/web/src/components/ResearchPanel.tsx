import { useCallback, useEffect, useState } from 'react'
import type { FormEvent } from 'react'
import {
  RESEARCH_DEPTHS,
  type Device,
  type Project,
  type ResearchDepth,
  type ResearchRun,
} from '@overseeker/shared'
import {
  cancelResearchRun,
  deleteResearchRun,
  downloadRichArtifactExport,
  errorMessage,
  exportRichArtifact,
  listResearchRuns,
  startResearchRun,
} from '../api.js'
import { Banner, EmptyState, Tag } from '../ui/index.js'

interface ResearchPanelProps {
  devices: Device[]
  projects: Project[]
  onClose: () => void
  onOpenConversation: (conversationId: string) => void
  onOpenArtifactsLibrary: () => void
}

const DEPTH_LABELS: Record<ResearchDepth, string> = {
  quick: 'Quick (focused overview)',
  standard: 'Standard (multi-source synthesis)',
  deep: 'Deep (exhaustive investigation)',
}

/**
 * Research mode drawer: launch long-running multi-source
 * research runs tracked in Mission Control and ending in a versioned report
 * document artifact.
 */
export function ResearchPanel({
  devices,
  projects,
  onClose,
  onOpenConversation,
  onOpenArtifactsLibrary,
}: ResearchPanelProps) {
  const [runs, setRuns] = useState<ResearchRun[]>([])
  const [loading, setLoading] = useState(true)
  const [topic, setTopic] = useState('')
  const [depth, setDepth] = useState<ResearchDepth>('standard')
  const [sourcesText, setSourcesText] = useState('')
  const [deviceId, setDeviceId] = useState(() => devices[0]?.id ?? '')
  const [projectId, setProjectId] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')

  useEffect(() => {
    if (!deviceId && devices[0]?.id) setDeviceId(devices[0].id)
  }, [deviceId, devices])

  const reload = useCallback(async () => {
    try {
      const list = await listResearchRuns()
      setRuns(list)
    } catch (err: unknown) {
      setError(errorMessage(err))
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    void reload()
    const timer = setInterval(() => void reload(), 4_000)
    return () => clearInterval(timer)
  }, [reload])

  async function handleStart(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (busy || !topic.trim() || !deviceId) return
    setBusy(true)
    setError('')
    setNotice('')
    try {
      const sources = sourcesText
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => line.length > 0)
      const created = await startResearchRun({
        topic: topic.trim(),
        deviceId,
        depth,
        sources,
        projectId: projectId || undefined,
      })
      setRuns((prev) => [created, ...prev])
      setTopic('')
      setSourcesText('')
      setNotice('Research run started — tracked live in Mission Control.')
    } catch (err: unknown) {
      setError(errorMessage(err))
    } finally {
      setBusy(false)
    }
  }

  async function handleCancel(id: string) {
    setBusy(true)
    setError('')
    try {
      await cancelResearchRun(id)
      await reload()
    } catch (err: unknown) {
      setError(errorMessage(err))
    } finally {
      setBusy(false)
    }
  }

  async function handleDelete(id: string) {
    setBusy(true)
    setError('')
    try {
      await deleteResearchRun(id)
      setRuns((prev) => prev.filter((r) => r.id !== id))
    } catch (err: unknown) {
      setError(errorMessage(err))
    } finally {
      setBusy(false)
    }
  }

  async function handleDownloadReport(artifactId: string) {
    setError('')
    try {
      const file = await exportRichArtifact(artifactId, 'source')
      downloadRichArtifactExport(file)
    } catch (err: unknown) {
      setError(errorMessage(err))
    }
  }

  return (
    <section className="drawer settings-drawer" aria-label="Research mode">
      <div className="drawer-header view-header">
        <strong>Research</strong>
        <span className="muted small">
          Long-running, multi-source runs that finish as versioned report artifacts
        </span>
        <span className="spacer" />
        <button type="button" className="ghost" onClick={onClose}>
          Close
        </button>
      </div>

      <div className="settings-body">
        <form className="member-form account-form" onSubmit={handleStart}>
          <div className="field field-wide">
            <label htmlFor="research-topic">Research question / topic</label>
            <input
              id="research-topic"
              type="text"
              value={topic}
              placeholder="e.g. Compare self-hosted Postgres backup strategies for small teams"
              disabled={busy}
              onChange={(e) => setTopic(e.target.value)}
            />
          </div>
          <div className="field">
            <label htmlFor="research-depth">Depth</label>
            <select
              id="research-depth"
              value={depth}
              disabled={busy}
              onChange={(e) => setDepth(e.target.value as ResearchDepth)}
            >
              {RESEARCH_DEPTHS.map((d) => (
                <option key={d} value={d}>
                  {DEPTH_LABELS[d]}
                </option>
              ))}
            </select>
          </div>
          <div className="field">
            <label htmlFor="research-device">Device</label>
            <select
              id="research-device"
              value={deviceId}
              disabled={busy || devices.length === 0}
              onChange={(e) => setDeviceId(e.target.value)}
            >
              {devices.length === 0 ? (
                <option value="">No devices registered</option>
              ) : (
                devices.map((d) => (
                  <option key={d.id} value={d.id}>
                    {d.name} ({d.kind})
                  </option>
                ))
              )}
            </select>
          </div>
          {projects.length > 0 ? (
            <div className="field">
              <label htmlFor="research-project">Project (optional)</label>
              <select
                id="research-project"
                value={projectId}
                disabled={busy}
                onChange={(e) => setProjectId(e.target.value)}
              >
                <option value="">None</option>
                {projects.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                  </option>
                ))}
              </select>
            </div>
          ) : null}
          <div className="field field-wide">
            <label htmlFor="research-sources">Seed sources (optional, one URL or path per line)</label>
            <textarea
              id="research-sources"
              rows={3}
              value={sourcesText}
              placeholder="https://example.com/docs&#10;docs/architecture.md"
              disabled={busy}
              onChange={(e) => setSourcesText(e.target.value)}
            />
          </div>
          <div className="member-form-actions">
            <button
              type="submit"
              className="primary"
              disabled={busy || !topic.trim() || !deviceId}
            >
              {busy ? 'Starting…' : 'Start research'}
            </button>
          </div>
        </form>

        {error ? (
          <Banner tone="danger" role="alert">
            {error}
          </Banner>
        ) : null}
        {notice ? (
          <Banner tone="ok" role="status">
            {notice}
          </Banner>
        ) : null}

        <div className="settings-block">
          <strong>Your research runs</strong>
          {loading ? (
            <p className="muted small">Loading research runs…</p>
          ) : runs.length === 0 ? (
            <EmptyState
              title="No research runs yet"
              description="Start a multi-source research run above to generate a versioned report artifact."
              className="compact-empty"
            />
          ) : (
            <ul className="list">
              {runs.map((run) => (
                <li key={run.id} className="session-row research-run-row">
                  <div className="research-run-main">
                    <div className="research-run-head">
                      <Tag
                        tone={
                          run.status === 'completed'
                            ? 'ok'
                            : run.status === 'failed'
                              ? 'danger'
                              : 'accent'
                        }
                      >
                        {run.status}
                      </Tag>
                      <Tag tone="neutral">{run.depth}</Tag>
                      <strong>{run.topic}</strong>
                    </div>
                    <div className="muted small">
                      {run.deviceName ? `${run.deviceName} · ` : ''}
                      Started {new Date(run.createdAt).toLocaleString()}
                      {run.sources.length > 0 ? ` · ${run.sources.length} seed source(s)` : ''}
                    </div>
                    {run.error ? <div className="error small">{run.error}</div> : null}
                  </div>
                  <div className="research-run-actions">
                    <button
                      type="button"
                      className="ghost small"
                      onClick={() => onOpenConversation(run.conversationId)}
                    >
                      Open chat
                    </button>
                    {run.reportArtifactId ? (
                      <>
                        <button
                          type="button"
                          className="primary small"
                          onClick={onOpenArtifactsLibrary}
                        >
                          View in Library
                        </button>
                        <button
                          type="button"
                          className="ghost small"
                          onClick={() => void handleDownloadReport(run.reportArtifactId!)}
                        >
                          Download .md
                        </button>
                      </>
                    ) : null}
                    {run.status === 'running' ? (
                      <button
                        type="button"
                        className="danger small"
                        disabled={busy}
                        onClick={() => void handleCancel(run.id)}
                      >
                        Cancel
                      </button>
                    ) : (
                      <button
                        type="button"
                        className="ghost danger small"
                        disabled={busy}
                        onClick={() => void handleDelete(run.id)}
                      >
                        Delete
                      </button>
                    )}
                  </div>
                </li>
              ))}
            </ul>
          )}
        </div>
      </div>
    </section>
  )
}
