import { useImperativeHandle, type Ref } from 'react'
import { Button, Text } from '@orbit/design-system'
import { ArrowLeft, ChevronRight } from 'lucide-react'
import templates from './templates.json'
import styles from './AgentTemplates.module.css'

export type AgentTemplate = (typeof templates)[number]

export function AgentTemplates({ choose, close, homeRef }: {
  choose(template: AgentTemplate): void
  close(): void
  homeRef?: Ref<() => void>
}) {
  useImperativeHandle(homeRef, () => close)
  return (
    <section className={styles.library} aria-label="Agent templates">
      <div className={styles.title}>
        <Text as="h2" variant="heading-h3">Agent templates</Text>
        <Button hierarchy="ghost" size="sm" startIcon={<ArrowLeft />} onClick={close}>Back to agents</Button>
      </div>
      <Text variant="body-sm" tone="secondary">
        Choose a starting point to inspect and personalize. Each install creates a local draft you own.
        Template updates never change your copies.
      </Text>
      <div className={styles.columns}>
        {[...new Set(templates.map(t => t.category))].map(category => (
          <section key={category} aria-label={category}>
            <Text as="h3" variant="body-emphasis-md">{category}</Text>
            {templates.filter(t => t.category === category).map(template => (
              <button key={template.name} className={styles.entry} onClick={() => choose(template)}>
                <span>
                  <Text as="span" variant="body-emphasis-md">{template.name}</Text>
                  <Text as="span" variant="body-sm" tone="secondary">{template.summary}</Text>
                </span>
                <ChevronRight size={16} aria-hidden />
              </button>
            ))}
          </section>
        ))}
      </div>
    </section>
  )
}
