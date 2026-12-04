/** Props that make an element inert (no pointer, focus or keys) when `on`. React 18 has no `inert` prop. */
export const inertWhen = (on: boolean): object => (on ? { inert: '' } : {})
