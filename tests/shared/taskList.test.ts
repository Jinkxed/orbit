import { describe, expect, it } from 'vitest'
import { applyTaskUpdate, currentStep, doneCount, taskListLine, taskStatus, tasksSettled, type TaskStep } from '../../src/shared/taskList'

const steps = (...statuses: TaskStep['status'][]): TaskStep[] => statuses.map((status, i) => ({ text: `Step ${i + 1}`, status }))

describe('applyTaskUpdate', () => {
  it('a replace starts the list over; an empty one clears it', () => {
    const list = applyTaskUpdate(steps('completed', 'in_progress'), { kind: 'replace', steps: steps('pending') })
    expect(list).toEqual([{ text: 'Step 1', status: 'pending' }])
    expect(applyTaskUpdate(list, { kind: 'replace', steps: [] })).toBeNull()
  })

  it('advance completes the step in progress and starts the next pending one', () => {
    expect(applyTaskUpdate(steps('completed', 'in_progress', 'pending', 'pending'), { kind: 'advance' })).toEqual(
      steps('completed', 'completed', 'in_progress', 'pending'),
    )
    // After the last step, nothing is left to start.
    expect(applyTaskUpdate(steps('completed', 'in_progress'), { kind: 'advance' })).toEqual(steps('completed', 'completed'))
    // With nothing in progress, it starts the first pending step.
    expect(applyTaskUpdate(steps('pending', 'pending'), { kind: 'advance' })).toEqual(steps('in_progress', 'pending'))
  })

  it('mark completes the 1-based done steps and starts the start step; out-of-range numbers are ignored', () => {
    expect(applyTaskUpdate(steps('in_progress', 'pending', 'pending', 'pending'), { kind: 'mark', done: [1, 2, 9], start: 4 })).toEqual(
      steps('completed', 'completed', 'pending', 'in_progress'),
    )
    expect(applyTaskUpdate(steps('in_progress', 'pending'), { kind: 'mark', done: [1, 2], start: null })).toEqual(steps('completed', 'completed'))
    expect(applyTaskUpdate(steps('in_progress'), { kind: 'mark', done: [0, -1], start: 7 })).toEqual(steps('in_progress'))
  })

  it('starting a step never changes another step: two can be in progress, as the Claude app shows', () => {
    // The app's own answer to this call on a real record: steps 2 and 4 in progress.
    expect(applyTaskUpdate(steps('completed', 'in_progress', 'pending', 'pending'), { kind: 'mark', done: [3], start: 4 })).toEqual(
      steps('completed', 'in_progress', 'completed', 'in_progress'),
    )
    expect(applyTaskUpdate(steps('in_progress', 'pending', 'pending'), { kind: 'mark', done: [], start: 3 })).toEqual(
      steps('in_progress', 'pending', 'in_progress'),
    )
    // A step listed done is done, whatever it was.
    expect(applyTaskUpdate(steps('in_progress', 'in_progress', 'pending'), { kind: 'mark', done: [1], start: 3 })).toEqual(
      steps('completed', 'in_progress', 'in_progress'),
    )
    // A start out of range starts nothing.
    expect(applyTaskUpdate(steps('in_progress', 'pending'), { kind: 'mark', done: [], start: 9 })).toEqual(steps('in_progress', 'pending'))
  })

  it('close completes every step', () => {
    expect(applyTaskUpdate(steps('completed', 'in_progress', 'pending'), { kind: 'close' })).toEqual(steps('completed', 'completed', 'completed'))
  })

  it('an update with no list to change leaves none', () => {
    expect(applyTaskUpdate(null, { kind: 'advance' })).toBeNull()
    expect(applyTaskUpdate(null, { kind: 'mark', done: [1], start: 2 })).toBeNull()
    expect(applyTaskUpdate(null, { kind: 'close' })).toBeNull()
  })

  it('never changes the list it is given', () => {
    const before = steps('in_progress', 'pending')
    applyTaskUpdate(before, { kind: 'advance' })
    expect(before).toEqual(steps('in_progress', 'pending'))
  })
})

describe('taskStatus', () => {
  it('reads the three statuses, anything else as pending', () => {
    expect(taskStatus('completed')).toBe('completed')
    expect(taskStatus('in_progress')).toBe('in_progress')
    expect(taskStatus('pending')).toBe('pending')
    expect(taskStatus('cancelled')).toBe('pending')
    expect(taskStatus(undefined)).toBe('pending')
  })
})

describe('list summaries', () => {
  it('counts done steps, finds the current one, and says it on one line', () => {
    const list = steps('completed', 'completed', 'completed', 'in_progress', 'pending', 'pending')
    expect(doneCount(list)).toBe(3)
    expect(currentStep(list)?.text).toBe('Step 4')
    expect(taskListLine(list)).toBe('3 of 6 done: Step 4')
  })

  it('without a step in progress, the line names the next pending step, else none', () => {
    expect(taskListLine(steps('completed', 'pending'))).toBe('1 of 2 done: Step 2')
    expect(taskListLine(steps('completed', 'completed'))).toBe('2 of 2 done')
  })

  it('a list is settled when every step is done', () => {
    expect(tasksSettled(steps('completed', 'completed'))).toBe(true)
    expect(tasksSettled(steps('completed', 'in_progress'))).toBe(false)
  })
})
