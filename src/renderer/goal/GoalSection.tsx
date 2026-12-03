import { Text } from '@orbit/design-system'
import type { ReactNode } from 'react'
import shared from './shared.module.css'

/** One titled section of the goal view, labelled by its heading. */
export function GoalSection({ id, title, children }: { id: string; title: string; children: ReactNode }) {
  return (
    <section aria-labelledby={id} className={shared.section}>
      <div className={shared.head}>
        <Text variant="body-emphasis-sm" as="h2" id={id}>
          {title}
        </Text>
      </div>
      {children}
    </section>
  )
}
