import { useEffect, useState } from 'react'
import type { FormEvent } from 'react'
import { MAX_API_TOKEN_DAYS, type ApiTokenScope, type ApiTokenSummary } from '@morehelm/shared'
import { createApiToken, errorMessage, listApiTokens, revokeApiToken } from '../api.js'
import { copyText } from '../clipboard.js'
import { Banner, Button, ButtonGroup, Input, SectionCard, Select, Switch, Tag } from '../ui/index.js'
import { ReauthFields } from './ReauthFields.js'

const SCOPE_LABELS: Record<ApiTokenScope, string> = {
  'chats:read': 'Read chats',
  'chats:write': 'Start and message chats',
}

/** Personal tokens for outside agents (docs/automation.md). */
export function ApiTokens() {
  const [tokens, setTokens] = useState<ApiTokenSummary[]>([])
  const [name, setName] = useState('')
  const [read, setRead] = useState(true)
  const [write, setWrite] = useState(false)
  const [days, setDays] = useState(30)
  const [password, setPassword] = useState('')
  const [totpCode, setTotpCode] = useState('')
  const [secret, setSecret] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const endpoint = `${window.location.origin}/api/hub-mcp`

  const load = () =>
    listApiTokens()
      .then(setTokens)
      .catch((err: unknown) => setError(errorMessage(err)))
  useEffect(() => {
    void load()
  }, [])

  async function handleCreate(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    setBusy(true)
    setError('')
    try {
      const scopes: ApiTokenScope[] = [
        ...(read ? (['chats:read'] as const) : []),
        ...(write ? (['chats:write'] as const) : []),
      ]
      const made = await createApiToken({ name: name.trim(), scopes, expiresInDays: days, password, totpCode })
      setSecret(made.secret)
      setName('')
      setPassword('')
      setTotpCode('')
      await load()
    } catch (err: unknown) {
      setError(errorMessage(err))
    } finally {
      setBusy(false)
    }
  }

  return (
    <SectionCard
      title="Outside agents (API tokens)"
      description="Let an agent outside MoreHelm, such as one in your terminal, use your chats over MCP. A token reaches only your own chats and computers, never settings or saved keys."
    >
      <div className="settings-stack-sm">
        <span className="muted small">
          MCP address: <code>{endpoint}</code>
        </span>
        <form className="settings-stack-sm" onSubmit={(e) => void handleCreate(e)} aria-label="Create API token">
          <div className="field">
            <label htmlFor="api-token-name">Name</label>
            <Input id="api-token-name" value={name} maxLength={80} required onChange={(e) => setName(e.target.value)} />
          </div>
          <Switch label={SCOPE_LABELS['chats:read']} checked={read} onCheckedChange={setRead} />
          <Switch
            label={SCOPE_LABELS['chats:write']}
            description="The agent can ask your computers to do things. Actions still wait for your approval, but an agent may read files without asking."
            checked={write}
            onCheckedChange={setWrite}
          />
          <div className="field">
            <label htmlFor="api-token-days">Expires after</label>
            <Select id="api-token-days" value={String(days)} onChange={(e) => setDays(Number(e.target.value))}>
              {[7, 30, 90, MAX_API_TOKEN_DAYS].map((n) => (
                <option key={n} value={n}>
                  {n} days
                </option>
              ))}
            </Select>
          </div>
          <ReauthFields
            idPrefix="api-token"
            action="create a token"
            password={password}
            onPassword={setPassword}
            totpCode={totpCode}
            onTotpCode={setTotpCode}
          />
          <div className="member-form-actions">
            <Button type="submit" variant="primary" disabled={busy || !name.trim() || (!read && !write)}>
              {busy ? 'Creating…' : 'Create token'}
            </Button>
          </div>
        </form>

        {error ? (
          <Banner tone="danger" role="alert">
            {error}
          </Banner>
        ) : null}
        {secret ? (
          <Banner
            tone="ok"
            action={
              <ButtonGroup>
                <Button variant="primary" size="sm" onClick={() => void copyText(secret)}>
                  Copy token
                </Button>
                <Button variant="ghost" size="sm" onClick={() => setSecret('')}>
                  Done
                </Button>
              </ButtonGroup>
            }
          >
            <div className="settings-stack-sm">
              <span>Copy this token now. It is not shown again.</span>
              <code className="settings-code-block">{secret}</code>
              <span className="muted small">Claude Code, for example:</span>
              <code className="settings-code-block">
                claude mcp add --transport http morehelm {endpoint} --header &quot;Authorization: Bearer
                TOKEN&quot;
              </code>
            </div>
          </Banner>
        ) : null}

        {tokens.length > 0 ? (
          <ul className="list settings-list-flush">
            {tokens.map((token) => (
              <li key={token.id} className="settings-item-row">
                <div className="settings-item-main">
                  <div className="settings-item-title-row">
                    <strong className="small">{token.name}</strong>
                    {token.scopes.map((scope) => (
                      <Tag key={scope} tone="neutral">
                        {SCOPE_LABELS[scope]}
                      </Tag>
                    ))}
                  </div>
                  <span className="muted small">
                    {Date.parse(token.expiresAt) < Date.now() ? 'Expired' : 'Expires'}{' '}
                    {new Date(token.expiresAt).toLocaleDateString()}
                    {token.lastUsedAt
                      ? ` · last used ${new Date(token.lastUsedAt).toLocaleString()}`
                      : ' · never used'}
                  </span>
                </div>
                <ButtonGroup>
                  <Button
                    variant="danger"
                    size="sm"
                    onClick={() =>
                      void revokeApiToken(token.id)
                        .then(load)
                        .catch((err: unknown) => setError(errorMessage(err)))
                    }
                  >
                    Revoke
                  </Button>
                </ButtonGroup>
              </li>
            ))}
          </ul>
        ) : null}
      </div>
    </SectionCard>
  )
}
