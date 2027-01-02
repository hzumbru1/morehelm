/** Do one workspace action, then read the status back: only the status call returns it. */
export async function runWorkspaceAction<S>(
  kind: 'start' | 'stop' | 'reset',
  api: Record<'start' | 'stop' | 'reset', () => Promise<unknown>> & { status: () => Promise<S> },
): Promise<S> {
  await api[kind]()
  return api.status()
}
