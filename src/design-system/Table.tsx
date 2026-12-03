import { forwardRef, type CSSProperties, type HTMLAttributes, type TableHTMLAttributes, type TdHTMLAttributes, type ThHTMLAttributes } from 'react'
import { cx } from './internal'
import type { SpaceToken } from './Stack'
import styles from './Table.module.css'

export type TableLayout = 'auto' | 'fixed'
export type TableCellAlign = 'start' | 'end'

export interface TableProps extends TableHTMLAttributes<HTMLTableElement> {
  layout?: TableLayout
  /** Every cell's top and bottom padding. */
  paddingY?: SpaceToken
  /** The header cells' own, in place of `paddingY`. */
  headerPaddingY?: SpaceToken
}

export interface TableCellProps extends Omit<TdHTMLAttributes<HTMLTableCellElement>, 'align'> {
  align?: TableCellAlign
}

export interface TableHeaderCellProps extends Omit<ThHTMLAttributes<HTMLTableCellElement>, 'align'> {
  align?: TableCellAlign
}

/**
 * A full-width native table that scrolls sideways in its own box rather than widening the page. It sets cell padding
 * and alignment only: rules, type and color are the caller's. Ref, `className` and native props go to the `<table>`.
 */
const Root = forwardRef<HTMLTableElement, TableProps>(function Table({ layout = 'auto', paddingY, headerPaddingY, className, style, ...props }, ref) {
  const pad = (token: SpaceToken | undefined) => (token ? `var(--${token})` : undefined)
  const vars = { '--cell-pad-y': pad(paddingY) ?? '0px', '--head-pad-y': pad(headerPaddingY ?? paddingY) ?? '0px' } as CSSProperties
  return (
    <div className={styles.scroller}>
      <table ref={ref} className={cx(styles.table, className)} data-layout={layout} style={{ ...vars, ...style }} {...props} />
    </div>
  )
})

const Head = forwardRef<HTMLTableSectionElement, HTMLAttributes<HTMLTableSectionElement>>(function TableHead(props, ref) {
  return <thead ref={ref} {...props} />
})

const Body = forwardRef<HTMLTableSectionElement, HTMLAttributes<HTMLTableSectionElement>>(function TableBody(props, ref) {
  return <tbody ref={ref} {...props} />
})

const Row = forwardRef<HTMLTableRowElement, HTMLAttributes<HTMLTableRowElement>>(function TableRow(props, ref) {
  return <tr ref={ref} {...props} />
})

/** A column header unless `scope="row"` makes it a row's. */
const HeaderCell = forwardRef<HTMLTableCellElement, TableHeaderCellProps>(function TableHeaderCell({ align = 'start', scope = 'col', className, ...props }, ref) {
  return <th ref={ref} scope={scope} className={cx(styles.cell, styles.head, className)} data-align={align} {...props} />
})

const Cell = forwardRef<HTMLTableCellElement, TableCellProps>(function TableCell({ align = 'start', className, ...props }, ref) {
  return <td ref={ref} className={cx(styles.cell, className)} data-align={align} {...props} />
})

export const Table = Object.assign(Root, { Head, Body, Row, HeaderCell, Cell })
