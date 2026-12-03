import { forwardRef, type ComponentPropsWithoutRef, type ComponentPropsWithRef, type CSSProperties, type ElementType, type JSX, type ReactNode } from 'react'
import { cx } from './internal'
import styles from './Text.module.css'

/** A step of the type ramp. Each reads its five `--type-<variant>-*` tokens (tokens.css). */
export type TextVariant =
  | 'heading-h2'
  | 'heading-h3'
  | 'body-md'
  | 'body-sm'
  | 'body-xs'
  | 'body-emphasis-md'
  | 'body-emphasis-sm'
  | 'body-title-lg'
  | 'body-title-md'
  | 'body-title-sm'
  | 'body-title-xs'

/** A foreground token (`--fg-<tone>`), or `inherit` to take the color the surrounding element sets. */
export type TextTone = 'inherit' | 'primary' | 'secondary' | 'tertiary' | 'disabled' | 'accent-blue' | 'system-success' | 'system-warning' | 'system-destructive'

interface Ramp {
  className: string
  /** The tone when none is given. */
  tone: TextTone
  /** The weight a nested `<b>` takes: the next step up the same size. */
  bold: number
}

const RAMP: Record<TextVariant, Ramp> = {
  'heading-h2': { className: styles.headingH2!, tone: 'primary', bold: 600 },
  'heading-h3': { className: styles.headingH3!, tone: 'primary', bold: 600 },
  'body-md': { className: styles.bodyMd!, tone: 'secondary', bold: 500 },
  'body-sm': { className: styles.bodySm!, tone: 'tertiary', bold: 500 },
  'body-xs': { className: styles.bodyXs!, tone: 'primary', bold: 500 },
  'body-emphasis-md': { className: styles.bodyEmphasisMd!, tone: 'primary', bold: 600 },
  'body-emphasis-sm': { className: styles.bodyEmphasisSm!, tone: 'primary', bold: 600 },
  'body-title-lg': { className: styles.bodyTitleLg!, tone: 'primary', bold: 700 },
  'body-title-md': { className: styles.bodyTitleMd!, tone: 'primary', bold: 700 },
  'body-title-sm': { className: styles.bodyTitleSm!, tone: 'primary', bold: 700 },
  'body-title-xs': { className: styles.bodyTitleXs!, tone: 'primary', bold: 700 },
}

type OwnProps<E extends ElementType> = {
  /** Omit for a run nested in another Text: it keeps the parent's type and changes only its tone. */
  variant?: TextVariant
  tone?: TextTone
  as?: E
  className?: string
  children?: ReactNode
}

export type TextProps<E extends ElementType> = OwnProps<E> & Omit<ComponentPropsWithoutRef<E>, keyof OwnProps<E>>

type TextComponent = <E extends ElementType = 'p'>(props: TextProps<E> & { ref?: ComponentPropsWithRef<E>['ref'] }) => JSX.Element

/**
 * Text on the type ramp, a `<p>` unless `as` says otherwise. Its color goes in `--text-color`, which a parent's class
 * may set instead when the Text's tone is `inherit`.
 */
export const Text = forwardRef(function Text(
  { variant, tone, as: Element = 'p', className, style, ...rest }: OwnProps<ElementType> & { style?: CSSProperties },
  ref,
) {
  const ramp = variant ? RAMP[variant] : undefined
  const color = tone ?? ramp?.tone
  const vars = {
    '--text-color': color && color !== 'inherit' ? `var(--fg-${color})` : undefined,
    '--text-bold': ramp?.bold,
  } as CSSProperties
  return <Element ref={ref} className={cx(styles.text, ramp?.className, className)} style={{ ...vars, ...style }} {...rest} />
}) as TextComponent
