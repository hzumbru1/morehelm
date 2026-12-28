/**
 * ACP form elicitation ↔ question cards. The schema is agent-controlled and
 * the answers are browser-controlled, so both are bounded and checked here.
 */
import type { AgentQuestion, QuestionAnswers } from '@morehelm/shared'

const MAX_QUESTIONS = 20
const MAX_OPTIONS = 50
export const MAX_QUESTION_ANSWER_CHARS = 4000
/** OpenCode pairs each `q0` with a `q0_custom` text field for a typed answer. */
const CUSTOM = '_custom'

type Value = string | number | boolean | string[]

export interface ParsedQuestion extends AgentQuestion {
  type: string
  customKey: string | null
}

const record = (value: unknown): Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
const text = (value: unknown, max: number): string =>
  typeof value === 'string' ? value.slice(0, max) : ''

function optionsOf(field: Record<string, unknown>): AgentQuestion['options'] {
  if (field.type === 'boolean') {
    return [
      { value: 'true', label: 'Yes' },
      { value: 'false', label: 'No' },
    ]
  }
  const source = field.type === 'array' ? record(field.items) : field
  const titled = source.oneOf ?? source.anyOf
  const raw: unknown[] = Array.isArray(titled) ? titled : Array.isArray(source.enum) ? source.enum : []
  return raw.slice(0, MAX_OPTIONS).flatMap((entry) => {
    if (typeof entry === 'string') return [{ value: entry, label: entry }]
    const option = record(entry)
    if (typeof option.const !== 'string') return []
    const description = text(option.description, 500)
    return [
      {
        value: option.const,
        label: text(option.title, 200) || option.const.slice(0, 200),
        ...(description ? { description } : {}),
      },
    ]
  })
}

export function parseQuestions(schema: unknown): ParsedQuestion[] {
  const properties = record(record(schema).properties)
  return Object.entries(properties)
    .filter(([key]) => !(key.endsWith(CUSTOM) && key.slice(0, -CUSTOM.length) in properties))
    .slice(0, MAX_QUESTIONS)
    .map(([key, value]) => {
      const field = record(value)
      const options = optionsOf(field)
      const customKey = `${key}${CUSTOM}` in properties ? `${key}${CUSTOM}` : null
      return {
        key,
        header: text(field.title, 200),
        prompt: text(field.description, 4000),
        options,
        multiple: field.type === 'array',
        freeText: customKey !== null || options.length === 0,
        type: String(field.type),
        customKey,
      }
    })
}

/** The elicitation content for these answers, or null when they don't fit the questions. */
export function answerContent(
  questions: readonly ParsedQuestion[],
  answers: QuestionAnswers,
): Record<string, Value> | null {
  const content: Record<string, Value> = {}
  for (const [key, answer] of Object.entries(record(answers))) {
    const question = questions.find((entry) => entry.key === key)
    const { picked, text: typed } = record(answer)
    if (!question || !Array.isArray(picked) || typeof typed !== 'string') return null
    if (typed.length > MAX_QUESTION_ANSWER_CHARS) return null
    if (!picked.every((value) => question.options.some((option) => option.value === value))) return null
    const written = typed.trim()
    if (written && !question.freeText) return null
    if (!question.multiple && picked.length + (written ? 1 : 0) > 1) return null

    if (picked.length > 0) {
      content[key] = question.multiple
        ? (picked as string[])
        : question.type === 'boolean'
          ? picked[0] === 'true'
          : (picked[0] as string)
    }
    if (!written) continue
    if (question.customKey) content[question.customKey] = written
    else if (question.type === 'number' || question.type === 'integer') {
      const number = Number(written)
      if (!Number.isFinite(number) || (question.type === 'integer' && !Number.isInteger(number))) return null
      content[key] = number
    } else content[key] = question.multiple ? [written] : written
  }
  return content
}
