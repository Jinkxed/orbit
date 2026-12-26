import { Text } from '@orbit/design-system'
import { ChevronRight } from 'lucide-react'
import { calendarTemplate } from '../../shared/calendarAgent'
import { useWorkflowStorage } from '../plan/WorkflowState'
import library from './templates.json'
import { isProfileList, planTemplates, savedWorkflowTemplate } from './workflowTemplates'
import styles from './AgentTemplates.module.css'

export interface AgentTemplate {
  category: string
  name: string
  summary: string
  scope: string
  instructions: string
  review: string
  initialScope?: string
  formatInstructions?(scope: string, instructions: string): string
}

const templates = [calendarTemplate, ...library, ...planTemplates].map(template => ({ key: template.name, template }))

export function AgentTemplates({ choose }: { choose(template: AgentTemplate): void }) {
  const { value: profiles } = useWorkflowStorage('templates', [], isProfileList)
  const entries = [...templates, ...profiles.map(profile => ({ key: profile.id, template: savedWorkflowTemplate(profile) }))]
  return (
    <section className={styles.library} aria-label="Agent templates">
      <Text variant="body-sm" tone="secondary">
        Choose a template to personalize. Enable Calendar Agent directly or install a draft to configure.
        Template updates never change your copies.
      </Text>
      <div className={styles.columns}>
        {[...new Set(entries.map(({ template }) => template.category))].map(category => (
          <section key={category} aria-label={category}>
            <Text as="h3" variant="body-emphasis-md">{category}</Text>
            {entries.filter(({ template }) => template.category === category).map(({ key, template }) => (
              <button key={key} type="button" className={styles.entry} onClick={() => choose(template)}>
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
