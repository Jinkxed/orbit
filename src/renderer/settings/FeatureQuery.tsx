import { Search, Text } from '@orbit/design-system'
import type { ReactNode } from 'react'
import finder from './FeatureFinder.module.css'

export function FeatureQuery({ id, label, placeholder, query, setQuery, children }: {
  id: string
  label: string
  placeholder: string
  query: string
  setQuery(value: string): void
  children?: ReactNode
}) {
  return <>
    <Text as="label" id={id + '-label'} htmlFor={id} variant="body-emphasis-sm">{label}</Text>
    <div className={finder.controls}>
      <Search
        id={id}
        value={query}
        maxLength={512}
        placeholder={placeholder}
        onChange={(event) => setQuery(event.target.value)}
        onKeyDown={(event) => {
          if (event.nativeEvent.isComposing || event.key !== 'Escape' || !query) return
          event.preventDefault()
          setQuery('')
        }}
      />
      {children}
    </div>
  </>
}
