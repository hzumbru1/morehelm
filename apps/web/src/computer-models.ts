/** What Settings → Providers & models says about one computer's models. */
import type {
  DeviceLocalProvider,
  DeviceProviderCredentialStatus,
  DeviceProviders,
  LocalProviderKind,
  ProviderCredential,
  ProviderModel,
} from '@morehelm/shared'

const GOOGLE_AI_PLAN_PROVIDER_ID = 'google-ai-plan'
const GOOGLE_AI_PLAN_DISPLAY_NAME = 'Google AI Ultra'

export const SERVER_KINDS: Readonly<Record<LocalProviderKind, { name: string; address: string }>> = {
  ollama: { name: 'Ollama', address: 'http://127.0.0.1:11434' },
  lmstudio: { name: 'LM Studio', address: 'http://127.0.0.1:1234' },
  unsloth: { name: 'Unsloth Studio', address: 'http://127.0.0.1:8888' },
  vllm: { name: 'vLLM', address: 'http://127.0.0.1:8000' },
  custom: { name: 'Other (OpenAI-compatible)', address: '' },
}

/** Provider ids the agent knows, for the API key form. Any other id can be typed. */
export const KEY_PROVIDERS: Readonly<Record<string, string>> = {
  openai: 'OpenAI',
  anthropic: 'Anthropic',
  google: 'Google',
  openrouter: 'OpenRouter',
  mistral: 'Mistral',
  xai: 'xAI',
  deepseek: 'DeepSeek',
  groq: 'Groq',
}

export function keyProviderName(id: string): string {
  return Object.hasOwn(KEY_PROVIDERS, id) ? KEY_PROVIDERS[id]! : id
}

export function serverName(server: Pick<DeviceLocalProvider, 'kind' | 'provider'>): string {
  return server.kind === 'custom' ? server.provider : SERVER_KINDS[server.kind].name
}

export function countModels(count: number): string {
  return `${count} model${count === 1 ? '' : 's'}`
}

/** One plain sentence for a computer whose models could not be listed. */
export function computerProblem(error: string): string {
  if (/disconnected/i.test(error)) return 'This computer is disconnected. Reconnect it in Devices.'
  if (/rejected the device token/i.test(error)) {
    return 'This computer refused the saved token. Edit the computer in Devices and enter its current token.'
  }
  if (/does not support agent discovery/i.test(error)) {
    return 'This computer runs an older Open Terminal. Update it to see its models.'
  }
  if (/local hub-host device access is disabled/i.test(error)) {
    return 'Running chats directly on this hub is turned off. Add it as an Open Terminal computer in Devices instead.'
  }
  // These three come from the computer MoreHelm itself runs on.
  if (/not installed on the hub/i.test(error)) {
    return 'OpenCode is not installed on this computer. Install it there, then check again.'
  }
  if (/is OpenCode responding/i.test(error)) {
    return 'OpenCode did not answer in time. Make sure it works on this computer, then check again.'
  }
  if (/no models are available/i.test(error)) {
    return 'This computer has no models yet. Use Add models to connect some.'
  }
  if (/unreachable|timed out|ECONN/i.test(error)) {
    return 'MoreHelm can’t reach this computer. Check that it is turned on and connected.'
  }
  return 'MoreHelm couldn’t list the models on this computer.'
}

/**
 * Runs `check` for at most `limit` computers at once. A browser opens six
 * connections per site, and a computer that does not answer holds one for
 * 30 seconds, so checking them all together would stall everything else.
 * A computer asked for again while its check runs is checked once more after.
 * `first` is for one a person is waiting for: it starts now, over the limit, and
 * makes the answer of a check that is already running outdated.
 */
export function checkQueue(
  limit: number,
  check: (id: string, isOutdated: () => boolean) => Promise<void>,
): (id: string, first?: boolean) => void {
  let waiting: string[] = []
  const outdated = new Set<string>()
  const running = new Set<string>()
  const start = (id: string) => {
    waiting = waiting.filter((row) => row !== id)
    outdated.delete(id)
    running.add(id)
    void check(id, () => outdated.has(id)).finally(() => {
      running.delete(id)
      if (outdated.has(id)) start(id)
      else next()
    })
  }
  const next = () => {
    while (running.size < limit) {
      const id = waiting.find((row) => !running.has(row))
      if (id === undefined) return
      start(id)
    }
  }
  return (id, first = false) => {
    if (first && running.has(id)) outdated.add(id)
    else if (first) start(id)
    else if (!waiting.includes(id)) waiting.push(id)
    next()
  }
}

/** One line of a computer's list: where some of its models come from. */
export interface ModelSource {
  id: string
  name: string
  from: string
  models: ProviderModel[]
  /** The models are only the ones saved for the server: the computer does not offer them. */
  savedOnly?: boolean
  problem?: string
  /** Changed here after it was sent, so the computer still has the old one. */
  stale?: boolean
  /** Set when this is a model server saved for the computer. */
  server?: DeviceLocalProvider
  /** Set when this is a saved API key that is on the computer, or could be sent to it. */
  key?: DeviceProviderCredentialStatus
}

export function modelSources(
  remote: boolean,
  listed: DeviceProviders | null,
  servers: DeviceLocalProvider[],
  savedKeys: Pick<ProviderCredential, 'provider' | 'updatedAt'>[],
): ModelSource[] {
  const providers = listed?.providers ?? []
  // A remote computer reports every model under one agent row, so the part
  // before the slash, not the row, says which provider a model belongs to.
  const models = new Map<string, ProviderModel[]>()
  for (const model of providers.flatMap((provider) => provider.models)) {
    const id = model.id.split('/')[0]!
    const group = models.get(id) ?? []
    if (!group.some((known) => known.id === model.id)) group.push(model)
    models.set(id, group)
  }
  const problemOf = (id: string) => {
    const row = providers.find((provider) => provider.id === id)
    return row && !row.available ? row.error : undefined
  }

  const sources: ModelSource[] = servers.map((server) => {
    const reported = models.get(server.provider)
    return {
      id: server.provider,
      name: serverName(server),
      from: `Model server at ${server.baseUrl}`,
      models:
        reported ?? server.models.map((name) => ({ id: `${server.provider}/${name}`, name })),
      savedOnly: !reported,
      problem: !remote
        ? problemOf(server.provider)
        : server.delivered && !listed?.error && problemOf(server.provider)
          ? 'This computer can’t use it right now. Check that the server is running.'
          : undefined,
      stale: server.deliveredStale,
      server,
    }
  })
  if (remote) {
    for (const key of listed?.credentials ?? []) {
      // No send button for a computer that has its own key, or can't be reached.
      if (!key.delivered && (!key.hubStored || key.deviceModels > 0 || listed?.error)) continue
      const saved = savedKeys.find((row) => row.provider === key.provider)
      sources.push({
        id: key.provider,
        name: keyProviderName(key.provider),
        from: key.delivered ? 'API key sent from MoreHelm' : 'Saved API key',
        models: models.get(key.provider) ?? [],
        stale: Boolean(key.deliveredAt && saved && saved.updatedAt > key.deliveredAt),
        key,
      })
    }
  }
  // Nothing else can run while the computer itself has a problem.
  if (!listed || listed.error) return sources

  const shown = new Set(sources.map((source) => source.id))
  for (const provider of providers) {
    if (!provider.available && provider.models.length === 0 && !models.has(provider.id)) {
      models.set(provider.id, [])
    }
  }
  for (const [id, group] of models) {
    if (shown.has(id)) continue
    const row = providers.find((provider) => provider.id === id)
    const shared = id.startsWith('shared-')
    const isGoogleAiPlan = id === GOOGLE_AI_PLAN_PROVIDER_ID
    sources.push({
      id,
      name: isGoogleAiPlan
        ? GOOGLE_AI_PLAN_DISPLAY_NAME
        : row
          ? row.name.replace(/ \(Shared\)$/, '')
          : keyProviderName(id),
      from: shared
        ? 'Shared with the workspace'
        : isGoogleAiPlan
          ? 'Google AI Ultra sign-in via OpenCode'
          : row?.auth?.active === 'chatgpt-subscription'
            ? 'ChatGPT sign-in, counts against the ChatGPT plan'
            : !remote && savedKeys.some((row) => row.provider === id)
              ? 'Your saved API key'
              : listed.credentials?.some((key) => key.provider === id && key.hubStored)
                ? 'This computer’s own API key'
                : id === 'opencode'
                  ? 'Comes with OpenCode'
                  : 'Set up on this computer',
      models: group,
      problem:
        shared && group.length === 0
          ? 'No models yet. Choose Find models under Shared with the workspace.'
          : problemOf(id),
    })
  }
  return sources
}
