import { useEffect, useState } from 'react'
import type { LegalAcceptanceStatus, LegalDocuments } from '@morehelm/shared'
import { acceptLegalTerms, errorMessage, getLegalDocuments } from '../api.js'
import {
  Banner,
  Button,
  ButtonGroup,
  Dialog,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
} from '../ui/index.js'

type LegalTab = 'terms' | 'disclaimer' | 'license'

interface LegalModalProps {
  mode: 'gate' | 'viewer'
  acceptance?: LegalAcceptanceStatus | null
  onAccepted?: (status: LegalAcceptanceStatus) => void
  onClose?: () => void
  onLogout?: () => void
}

/**
 * Licensing, Terms of Use & Liability Disclaimer modal.
 *
 * - `mode="gate"`: shown once per `termsVersion` after login until the user
 *   explicitly accepts the AS-IS / no-warranty / limitation-of-liability terms.
 * - `mode="viewer"`: dismissible modal reachable from the sidebar footer and
 *   login screen to inspect LICENSE, TERMS.md, and DISCLAIMER.md at any time.
 */
export function LegalModal({
  mode,
  acceptance,
  onAccepted,
  onClose,
  onLogout,
}: LegalModalProps) {
  const [docs, setDocs] = useState<LegalDocuments | null>(null)
  const [tab, setTab] = useState<LegalTab>('terms')
  const [checked, setChecked] = useState(false)
  const [loading, setLoading] = useState(true)
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState('')

  useEffect(() => {
    let cancelled = false
    setLoading(true)
    setError('')
    void getLegalDocuments()
      .then((loaded) => {
        if (!cancelled) setDocs(loaded)
      })
      .catch((err) => {
        if (!cancelled) setError(errorMessage(err))
      })
      .finally(() => {
        if (!cancelled) setLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [])

  async function handleAccept() {
    if (!docs || !checked || submitting) return
    setSubmitting(true)
    setError('')
    try {
      const status = await acceptLegalTerms(docs.termsVersion)
      onAccepted?.(status)
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setSubmitting(false)
    }
  }

  const subtitleParts = [
    docs ? `${docs.licenseName} · Terms version ${docs.termsVersion}` : 'Loading legal documents…',
  ]
  if (acceptance?.accepted && acceptance.acceptedAt) {
    subtitleParts.push(`Accepted ${new Date(acceptance.acceptedAt).toLocaleString()}`)
  }

  const footer =
    mode === 'gate' ? (
      <div className="legal-gate-footer">
        <label className="legal-accept-label">
          <input
            type="checkbox"
            className="native-check"
            checked={checked}
            onChange={(e) => setChecked(e.target.checked)}
          />
          <span className="legal-accept-text">
            I have read and agree (individually and on behalf of my organization, if applicable) to
            the MoreHelm Terms of Use, AI Agent Risk Disclaimer, and Apache-2.0 License,
            including that the software is provided <strong>AS IS</strong> without warranty or
            author liability.
          </span>
        </label>
        <ButtonGroup align="end">
          {onLogout ? (
            <Button variant="ghost" onClick={onLogout} disabled={submitting}>
              Decline &amp; log out
            </Button>
          ) : null}
          <Button
            variant="primary"
            disabled={!checked || !docs || submitting}
            onClick={() => void handleAccept()}
          >
            {submitting ? 'Recording…' : 'Accept & continue'}
          </Button>
        </ButtonGroup>
      </div>
    ) : onClose ? (
      <Button variant="secondary" onClick={onClose}>
        Close
      </Button>
    ) : undefined

  return (
    <Dialog
      open
      dismissible={mode === 'viewer'}
      onOpenChange={(nextOpen) => {
        if (!nextOpen && mode === 'viewer') onClose?.()
      }}
      size="lg"
      title={
        mode === 'gate'
          ? 'Review & accept MoreHelm Terms of Use'
          : 'License, Terms of Use & Liability Disclaimer'
      }
      description={subtitleParts.join(' · ')}
      ariaLabel="License, Terms of Use, and Liability Disclaimer"
      footer={footer}
    >
      <div className="legal-modal-body">
        {docs?.summary ? <Banner tone="accent">{docs.summary}</Banner> : null}

        <Tabs
          value={tab}
          onValueChange={(next) => setTab(next as LegalTab)}
          className="legal-tabs"
        >
          <TabsList aria-label="Legal documents">
            <TabsTrigger value="terms">Terms of Use</TabsTrigger>
            <TabsTrigger value="disclaimer">AI Risk Disclaimer</TabsTrigger>
            <TabsTrigger value="license">License</TabsTrigger>
          </TabsList>

          <TabsContent value="terms" className="legal-doc-pane">
            {loading ? (
              <p className="muted small">Loading document…</p>
            ) : (
              <pre className="legal-doc-pre">{docs?.termsMarkdown ?? ''}</pre>
            )}
          </TabsContent>

          <TabsContent value="disclaimer" className="legal-doc-pane">
            {loading ? (
              <p className="muted small">Loading document…</p>
            ) : (
              <pre className="legal-doc-pre">{docs?.disclaimerMarkdown ?? ''}</pre>
            )}
          </TabsContent>

          <TabsContent value="license" className="legal-doc-pane">
            <div className="legal-doc-heading">
              License ({docs?.licenseName ?? 'Apache-2.0'})
            </div>
            {loading ? (
              <p className="muted small">Loading document…</p>
            ) : (
              <pre className="legal-doc-pre">{docs?.licenseText ?? ''}</pre>
            )}
          </TabsContent>
        </Tabs>

        {error ? (
          <Banner tone="danger" role="alert">
            {error}
          </Banner>
        ) : null}
      </div>
    </Dialog>
  )
}
