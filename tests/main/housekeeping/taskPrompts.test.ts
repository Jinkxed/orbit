import { describe, expect, it } from 'vitest'
import { claudeArgs } from '../../../src/main/housekeeping/claude'
import { usesConnectors } from '../../../src/main/housekeeping/connectors'
import { geminiPrompt } from '../../../src/main/housekeeping/gemini'
import { TASKS, parseOutput, validate } from '../../../src/main/housekeeping/prompts'
import { SCREEN_VERDICTS } from '../../../src/shared/types'

type Schema = { properties: Record<string, Schema>; required: string[]; additionalProperties: boolean; items?: Schema; enum?: string[] }
const itemsOf = (schema: Schema, key: string) => schema.properties[key]!.items!
const EM_DASH = String.fromCharCode(0x2014)

describe('group_tasks', () => {
  const schema = TASKS.group_tasks.schema as unknown as Schema

  it('has a strict schema at every level', () => {
    expect(schema.additionalProperties).toBe(false)
    expect(schema.required).toEqual(['groups'])
    const group = itemsOf(schema, 'groups')
    expect(group.additionalProperties).toBe(false)
    expect([...group.required].sort()).toEqual(['existing', 'ids', 'name'])
    expect(group.properties['name']).toMatchObject({ type: 'string', minLength: 1, maxLength: 60 })
    expect(group.properties['existing']).toEqual({ type: ['string', 'null'] })
  })

  it('asks for natural groups, existing groups by name, and no task in two groups', () => {
    const prompt = TASKS.group_tasks.prompt('INPUT-MARKER')
    expect(prompt).toContain('INPUT-MARKER')
    expect(prompt).toMatch(/same feature, repo or theme/)
    expect(prompt).toMatch(/1 to 60 characters/)
    expect(prompt).toMatch(/existing group's name/)
    expect(prompt).toMatch(/never put one task in two groups/i)
    expect(prompt).toMatch(/fits nowhere/)
    expect(prompt).not.toContain(EM_DASH)
  })

  it('validates the output shape', () => {
    expect(validate('group_tasks', { groups: [] })).toBe(true)
    expect(validate('group_tasks', { groups: [{ name: 'Retry', ids: ['a', 'b'], existing: null }] })).toBe(true)
    expect(validate('group_tasks', { groups: [{ name: 'Retry', ids: ['a'], existing: 'Docs' }] })).toBe(true)
    // An over-long name is dropped per group by planGrouping, not by failing the whole call.
    expect(validate('group_tasks', { groups: [{ name: 'x'.repeat(61), ids: ['a', 'b'], existing: null }] })).toBe(true)
    expect(validate('group_tasks', { groups: [{ name: 'Retry', ids: [7], existing: null }] })).toBe(false)
    expect(validate('group_tasks', { groups: [{ name: 'Retry', ids: ['a'] }] })).toBe(false)
    expect(validate('group_tasks', { groups: [{ name: 7, ids: ['a'], existing: null }] })).toBe(false)
    expect(validate('group_tasks', { groups: null })).toBe(false)
    expect(validate('group_tasks', {})).toBe(false)
  })
})

describe('screen_tasks', () => {
  const schema = TASKS.screen_tasks.schema as unknown as Schema

  it('has a strict schema at every level', () => {
    expect(schema.additionalProperties).toBe(false)
    expect(schema.required).toEqual(['verdicts'])
    const verdict = itemsOf(schema, 'verdicts')
    expect(verdict.additionalProperties).toBe(false)
    expect([...verdict.required].sort()).toEqual(['id', 'reason', 'rewrite', 'verdict'])
    expect(verdict.properties['verdict']!.enum).toEqual([...SCREEN_VERDICTS])
    expect(verdict.properties['reason']).toMatchObject({ type: 'string', minLength: 1, maxLength: 140 })
    expect(verdict.properties['rewrite']).toEqual({ type: ['string', 'null'] })
  })

  it('names each verdict and when it applies', () => {
    const prompt = TASKS.screen_tasks.prompt('INPUT-MARKER')
    expect(prompt).toContain('INPUT-MARKER')
    expect(prompt).toMatch(/working alone in the task's folder/)
    expect(prompt).toMatch(/"ready"[^.]*could do it now/)
    expect(prompt).toMatch(/"needs_detail"[^.]*rewrite/)
    expect(prompt).toMatch(/"human_only"[^.]*a call, a device check or a decision only the person can make/)
    expect(prompt).toMatch(/"not_needed"[^.]*source turn shows it done[^.]*restates the agent's own step/)
    expect(prompt).toMatch(/one sentence, at most 140 characters/)
    expect(prompt).not.toContain(EM_DASH)
  })

  it('validates only the list, so one malformed verdict never fails the call (acceptVerdicts drops it alone)', () => {
    expect(validate('screen_tasks', { verdicts: [] })).toBe(true)
    expect(validate('screen_tasks', { verdicts: [{ id: 'a', verdict: 'ready', reason: 'Clear and local.', rewrite: null }] })).toBe(true)
    expect(
      validate('screen_tasks', {
        verdicts: [
          { id: 'a', verdict: 'ready', reason: 'Clear and local.', rewrite: null },
          { id: 'b', verdict: 'maybe', reason: 'x', rewrite: null },
          { id: 'c', verdict: 'ready', reason: 'x'.repeat(500), rewrite: null },
          'junk',
        ],
      }),
    ).toBe(true)
    expect(validate('screen_tasks', { verdicts: 'no' })).toBe(false)
    expect(validate('screen_tasks', {})).toBe(false)
    expect(() => parseOutput('screen_tasks', '{"verdicts": "no"}')).toThrow(/housekeeping screen_tasks: malformed model output/)
  })
})

describe('both tasks on every backend', () => {
  it('load no connectors', () => {
    expect(usesConnectors('group_tasks')).toBe(false)
    expect(usesConnectors('screen_tasks')).toBe(false)
  })

  it('pass their schema to Claude with no tools and to Gemini in the prompt', () => {
    for (const task of ['group_tasks', 'screen_tasks'] as const) {
      const args = claudeArgs(task, ['linear'])
      expect(args[args.indexOf('--json-schema') + 1]).toBe(JSON.stringify(TASKS[task].schema))
      expect(args[args.indexOf('--tools') + 1]).toBe('')
      expect(args).toContain('--strict-mcp-config')
      expect(geminiPrompt(task, 'x')).toContain(JSON.stringify(TASKS[task].schema))
    }
  })
})
