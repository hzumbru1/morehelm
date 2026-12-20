import { forwardRef } from 'react'
import type {
  InputHTMLAttributes,
  SelectHTMLAttributes,
  TextareaHTMLAttributes,
} from 'react'

export type InputProps = InputHTMLAttributes<HTMLInputElement>
export type TextareaProps = TextareaHTMLAttributes<HTMLTextAreaElement>
export type SelectProps = SelectHTMLAttributes<HTMLSelectElement>

export const Input = forwardRef<HTMLInputElement, InputProps>(function Input(
  { className, ...rest },
  ref,
) {
  const classes = ['ui-input', className ?? ''].filter(Boolean).join(' ')
  return <input ref={ref} className={classes} {...rest} />
})

export const Textarea = forwardRef<HTMLTextAreaElement, TextareaProps>(function Textarea(
  { className, ...rest },
  ref,
) {
  const classes = ['ui-textarea', className ?? ''].filter(Boolean).join(' ')
  return <textarea ref={ref} className={classes} {...rest} />
})

export const Select = forwardRef<HTMLSelectElement, SelectProps>(function Select(
  { className, ...rest },
  ref,
) {
  const classes = ['ui-select', className ?? ''].filter(Boolean).join(' ')
  return <select ref={ref} className={classes} {...rest} />
})
