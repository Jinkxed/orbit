/** Whether keys sent to this element are someone typing (a field or editable text), not page keys. */
export const isTextField = (target: EventTarget | null): boolean =>
  target instanceof HTMLElement && (target.isContentEditable || target.matches('input, textarea, select'))
