import { captureTrustedRenderer, trustedHandle } from '../trustedIpc'
import type { PluginInstaller } from './install'

function pluginId(value: unknown): string {
  if (typeof value !== 'string' || value.length > 64 || value.trim() !== value || !/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/.test(value)) {
    throw new Error('Invalid plugin ID')
  }
  return value
}

export function registerPluginIpc(installer: PluginInstaller): void {
  trustedHandle('orbit:plugins:list', () => installer.list())
  trustedHandle('orbit:plugins:inspect', (event, url: unknown, id: unknown, useCli: unknown) =>
    installer.inspect(event.sender, url, id === undefined ? undefined : pluginId(id), captureTrustedRenderer(event), useCli === true),
  )
  trustedHandle('orbit:plugins:cancel', (event) => installer.cancel(event.sender))
  trustedHandle('orbit:plugins:confirm', (event, token: unknown) => {
    if (typeof token !== 'string' || token.length !== 36) throw new Error('Invalid release confirmation')
    return installer.confirm(event.sender, token, captureTrustedRenderer(event))
  })
  trustedHandle('orbit:plugins:enabled', (event, id: unknown, enabled: unknown) => {
    if (typeof enabled !== 'boolean') throw new Error('Invalid plugin enabled state')
    return installer.setEnabled(pluginId(id), enabled, captureTrustedRenderer(event))
  })
  trustedHandle('orbit:plugins:rollback', (event, id: unknown) => installer.rollback(pluginId(id), captureTrustedRenderer(event)))
  trustedHandle('orbit:plugins:remove', (event, id: unknown) => installer.remove(pluginId(id), captureTrustedRenderer(event)))
}
