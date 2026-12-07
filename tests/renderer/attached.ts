import { screen, within } from '@testing-library/react'

/** The files in the attachment strip within `scope`, by the label on each one's remove button; none without a strip. */
export function attachedFiles(scope?: HTMLElement): (string | null)[] {
  const strip = (scope ? within(scope) : screen).queryByRole('list', { name: 'Attached files' })
  return strip ? within(strip).getAllByRole('button', { name: /^Remove / }).map((b) => b.getAttribute('aria-label')) : []
}
