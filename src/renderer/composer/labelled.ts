/**
 * A composer control's accessible name, with the box it belongs to after it where the box is named (`label`, as Tell
 * Tasks is beside the new-session box on one screen): "Send (Tell Tasks)". The plain name when it is not.
 */
export const labelled = (name: string, label: string | undefined): string => (label ? `${name} (${label})` : name)
