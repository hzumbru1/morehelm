import type { ReactNode } from 'react'

export interface DataTableProps {
  fixed?: boolean
  ariaLabel?: string
  className?: string
  children: ReactNode
}

export function DataTable({ fixed = false, ariaLabel, className, children }: DataTableProps) {
  const wrapClasses = ['ui-table-wrap', className ?? ''].filter(Boolean).join(' ')
  const tableClasses = ['ui-table', fixed ? 'ui-table-fixed' : ''].filter(Boolean).join(' ')

  return (
    <div className={wrapClasses}>
      <table className={tableClasses} aria-label={ariaLabel}>
        {children}
      </table>
    </div>
  )
}
