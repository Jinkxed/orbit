import references from './references?raw'
import cards from './cards?raw'
import drafts from './drafts?raw'
import validation from '../../shared/plugins/connector?raw'
import transport from './connector?raw'
import codex from './codexReads?raw'
import projection from './projection?raw'
import rules from './profiles?raw'
import connections from './connections?raw'
import mapping from './managedReads?raw'
import managed from './claudeSession?raw'
import protocol from '../sites/mcp/claude?raw'

export const profilePayload = JSON.stringify([validation, transport, projection, rules, references, cards, drafts, connections, mapping, managed, protocol, codex])
