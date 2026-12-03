import { forwardRef, type CSSProperties, type HTMLAttributes } from 'react'
import { cx } from './internal'
import styles from './Stack.module.css'

/** A spacing token: the small gaps inside a component, or the padding scale between blocks. */
export type SpaceToken = 'gap-none' | 'gap-xs' | 'gap-sm' | 'gap-md' | 'gap-lg' | 'gap-xl' | 'padding-xs' | 'padding-sm' | 'padding-md' | 'padding-lg' | 'padding-xl' | 'padding-2xl'
export type StackElement = 'div' | 'span' | 'section' | 'header' | 'footer' | 'ul' | 'ol' | 'li' | 'form'
export type StackDirection = 'row' | 'column'
export type StackAlign = 'start' | 'center' | 'end' | 'stretch' | 'baseline'
export type StackJustify = 'start' | 'center' | 'end' | 'between'

export interface StackProps extends HTMLAttributes<HTMLElement> {
  as?: StackElement
  direction?: StackDirection
  gap?: SpaceToken
  align?: StackAlign
  justify?: StackJustify
  wrap?: boolean
}

const FLEX: Record<StackAlign | StackJustify, string> = {
  start: 'flex-start',
  center: 'center',
  end: 'flex-end',
  stretch: 'stretch',
  baseline: 'baseline',
  between: 'space-between',
}

/**
 * A flex row or column with a token gap, and no look of its own. Its layout rules carry no specificity, so a class
 * the caller adds overrides any of them.
 */
export const Stack = forwardRef<HTMLElement, StackProps>(function Stack(
  { as: Element = 'div', direction = 'column', gap = 'gap-none', align = 'stretch', justify = 'start', wrap = false, className, style, ...props },
  ref,
) {
  // Every variable is set on every Stack, so a nested one never picks up its parent's.
  const layout = {
    '--stack-direction': direction,
    '--stack-gap': `var(--${gap})`,
    '--stack-align': FLEX[align],
    '--stack-justify': FLEX[justify],
    '--stack-wrap': wrap ? 'wrap' : 'nowrap',
  } as CSSProperties
  return <Element ref={ref as never} className={cx(styles.stack, className)} style={{ ...layout, ...style }} {...props} />
})

export const HStack = forwardRef<HTMLElement, Omit<StackProps, 'direction'>>(function HStack(props, ref) {
  return <Stack ref={ref} direction="row" {...props} />
})

export const VStack = forwardRef<HTMLElement, Omit<StackProps, 'direction'>>(function VStack(props, ref) {
  return <Stack ref={ref} direction="column" {...props} />
})
