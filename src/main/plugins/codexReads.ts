import { createHash } from 'node:crypto'
import { canonicalJson } from '../../shared/guards'
import type { ConnectorProfile } from '../../shared/plugins/connector'
import { createConnector, type CodexMapping } from './connector'
import { managedReads, managedTools } from './managedReads'
import { ReadDenied } from './profiles'

// Linear for Orbit's approved profile already carries the equivalent managed reads.
// Pin the complete mapping, including identity selectors and projections. A different
// profile never inherits this translation, even from the same publisher.
const equivalent = '45773f5a153ca84101847857db90fe638594f7f78f6cea67ab98d5888a4a3dfa'

export function codexMapping(config: ConnectorProfile): CodexMapping | undefined {
  if (!config.claude || createHash('sha256').update(canonicalJson(config)).digest('hex') !== equivalent) return
  const names = managedTools(config)
  const qualified = (tool: string) => config.name + '.' + tool
  return {
    tools: [...names].map(qualified),
    bind(client, signal) {
      const session = managedReads({
        verify: client.verify,
        async call(tool, args) {
          if (!names.has(tool)) throw new ReadDenied()
          return client.call(qualified(tool), args)
        },
      }, config, signal)
      return {
        ...session,
        async identity() {
          const [workspace, user] = await session.identity!()
          if (typeof workspace.slug !== 'string' || !/^[a-z0-9_-]+$/i.test(workspace.slug) ||
              workspace.url !== config.origin + '/' + workspace.slug) throw new ReadDenied()
          return [workspace, user]
        },
      }
    },
  }
}

export const codexConnector: typeof createConnector = (binary, signal, config, check) =>
  createConnector(binary, signal, config, check, codexMapping(config))
