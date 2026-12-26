import { Text } from '@orbit/design-system'
import { ChevronRight } from 'lucide-react'
import { calendarTemplate } from '../../shared/calendarAgent'
import library from './templates.json'
import styles from './AgentTemplates.module.css'

const templates = [calendarTemplate, ...library]

export type AgentTemplate = (typeof templates)[number]

export function AgentTemplates({ choose }: { choose(template: AgentTemplate): void }) {
  return (
    <section className={styles.library} aria-label="Agent templates">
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
