export const connector = {
  name: 'sample', origin: 'https://example.org', path: 'item',
  workspace: 'get_workspace', user: 'get_user', lookup: 'get_item',
  operations: [
    { name: 'get_workspace', variants: [{ args: {}, fields: ['id'] }] },
    { name: 'get_user', variants: [{ args: { query: { const: 'me' } }, fields: ['id'] }] },
    { name: 'get_item', variants: [{ args: { id: { format: 'uuid' as const } }, fields: ['id','uuid','url'] }] },
  ],
}
