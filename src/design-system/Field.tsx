import { createContext, useContext, useId, type ReactNode } from 'react'
import { VStack } from './Stack'
import { Text } from './Text'

export interface FieldProps {
  /** The control's id; one is made when omitted. */
  id?: string
  label: ReactNode
  /** One control (Input, Search, Textarea or Select): the label points at it. */
  children: ReactNode
  className?: string
}

const FieldId = createContext<string | undefined>(undefined)

/** A control with its label above it. */
export function Field({ id, label, children, className }: FieldProps) {
  const made = useId()
  const controlId = id ?? made
  return (
    <VStack gap="gap-lg" className={className}>
      <Text variant="body-title-sm" as="label" htmlFor={controlId}>
        {label}
      </Text>
      <FieldId.Provider value={controlId}>{children}</FieldId.Provider>
    </VStack>
  )
}

/** The id a control inside a Field takes, so the Field's label names it; outside one, the control's own. */
export function useFieldId(id?: string): string | undefined {
  return useContext(FieldId) ?? id
}
