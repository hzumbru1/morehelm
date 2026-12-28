import { useState, type FormEvent } from 'react'
import type { AgentQuestion, QuestionAnswers, StreamEvent } from '@morehelm/shared'
import { answerQuestion, errorMessage } from '../api.js'
import { Banner, Button, ButtonGroup, Input } from '../ui/index.js'

export type QuestionRequest = Extract<StreamEvent, { type: 'question.request' }>

/** The agent is waiting for an answer. The card goes when the hub says the question is closed. */
export function QuestionCard({
  conversationId,
  request,
  canAnswer,
}: {
  conversationId: string
  request: QuestionRequest
  canAnswer: boolean
}) {
  const [answers, setAnswers] = useState<QuestionAnswers>({})
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const answerFor = (key: string) => answers[key] ?? { picked: [], text: '' }
  const answered = Object.values(answers).some((a) => a.picked.length > 0 || a.text.trim())

  async function send(payload: QuestionAnswers | null) {
    setBusy(true)
    setError('')
    try {
      await answerQuestion(conversationId, request.id, payload)
    } catch (err) {
      setError(errorMessage(err))
      setBusy(false)
    }
  }

  function toggle(question: AgentQuestion, value: string, on: boolean) {
    const current = answerFor(question.key)
    const next = question.multiple
      ? { ...current, picked: on ? [...current.picked, value] : current.picked.filter((v) => v !== value) }
      : { picked: [value], text: '' }
    setAnswers({ ...answers, [question.key]: next })
  }

  function type(question: AgentQuestion, text: string) {
    const picked = question.multiple || !text ? answerFor(question.key).picked : []
    setAnswers({ ...answers, [question.key]: { picked, text } })
  }

  return (
    <form
      className="permission question-card"
      aria-label="Question from the agent"
      onSubmit={(event: FormEvent) => {
        event.preventDefault()
        if (answered) void send(answers)
      }}
    >
      <h3>The agent has a question</h3>
      {canAnswer ? null : (
        <p className="muted small">This conversation is shared with you read-only, so only its owner can answer.</p>
      )}
      {request.questions.map((question) => (
        <fieldset key={question.key} disabled={!canAnswer || busy}>
          <legend>{question.prompt || question.header}</legend>
          {question.options.map((option) => (
            <label key={option.value} className="checkbox-row">
              <input
                type={question.multiple ? 'checkbox' : 'radio'}
                className={question.multiple ? 'native-check' : undefined}
                name={`${request.id}-${question.key}`}
                checked={answerFor(question.key).picked.includes(option.value)}
                onChange={(event) => toggle(question, option.value, event.target.checked)}
              />
              <span>
                {option.label}
                {option.description ? <span className="muted small"> {option.description}</span> : null}
              </span>
            </label>
          ))}
          {question.freeText ? (
            <Input
              type="text"
              maxLength={4000}
              aria-label={`Your own answer: ${question.prompt || question.header}`}
              placeholder={question.options.length > 0 ? 'Or type your own answer…' : 'Type your answer…'}
              value={answerFor(question.key).text}
              onChange={(event) => type(question, event.target.value)}
            />
          ) : null}
        </fieldset>
      ))}
      {error ? <Banner tone="danger">{error}</Banner> : null}
      {canAnswer ? (
        <>
          <ButtonGroup>
            <Button type="submit" variant="primary" size="sm" disabled={busy || !answered}>
              Send answer
            </Button>
            <Button variant="ghost" size="sm" disabled={busy} onClick={() => void send(null)}>
              Skip
            </Button>
          </ButtonGroup>
          <p className="muted small">
            Without an answer by{' '}
            {new Date(request.expiresAt).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}, the agent
            carries on without one.
          </p>
        </>
      ) : null}
    </form>
  )
}
