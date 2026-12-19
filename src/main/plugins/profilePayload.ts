import references from './references?raw'
import cards from './cards?raw'
import drafts from './drafts?raw'
import validation from '../../shared/plugins/connector?raw'
import transport from './connector?raw'
import projection from './projection?raw'
import rules from './profiles?raw'

export const profilePayload = JSON.stringify([validation, transport, projection, rules, references, cards, drafts])
