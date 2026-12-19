import type { PluginSource } from '../../shared/plugins/manifest'
import { randomUUID } from 'node:crypto'
import { gt } from 'semver'
import { type InstalledPlugin, type PluginPreview, samePluginSource } from '../../shared/plugins/install'
import type { PluginInstallation, PluginStore, VerifiedBundle } from '../store/plugins'
import { readPluginArchive } from './archive'
import { GitHubPlugins, type GitHubRelease } from './github'
import { listInstallations, recoverInstallations, releaseInfo, verifyStored, withRelease } from './lifecycle'

type Preview = {
  display: PluginPreview
  gitHub: GitHubRelease
  bundle: VerifiedBundle
  archive: Buffer
  expires: number
  priorDigest: string | null
}

type Review = { controller: AbortController; current: () => boolean; preview?: Preview }
const REVIEW_TIME_MS = 5 * 60_000
const REQUEST_TIME_MS = 25_000

export class PluginInstaller {
  private reviews = new WeakMap<object, Review>()
  private queue = Promise.resolve<unknown>(undefined)
  private recovered?: Promise<void>

  constructor(
    private readonly store: PluginStore,
    private readonly github: GitHubPlugins,
    private readonly changed: (source: PluginSource) => void,
  ) {}

  private ready() {
    return this.recovered ??= recoverInstallations(this.store)
  }

  private exclusive<T>(work: () => Promise<T>): Promise<T> {
    const next = this.queue.then(async () => {
      await this.ready()
      return work()
    })
    this.queue = next.catch(() => {})
    return next
  }

  async list(): Promise<InstalledPlugin[]> {
    await this.ready()
    return listInstallations(this.store)
  }

  cancel(context: object): void {
    this.reviews.get(context)?.controller.abort()
    this.reviews.delete(context)
  }

  private get(id: string): PluginInstallation | undefined {
    return this.store.list().find(({ active }) => active.source.pluginId === id)
  }

  private require(id: string): PluginInstallation {
    const existing = this.get(id)
    if (!existing) throw new Error('Plugin is not installed')
    return existing
  }

  private action(bundle: VerifiedBundle, prior: PluginInstallation | undefined): PluginPreview['action'] {
    if (!prior) {
      if (this.store.list().some(({ active }) => active.source.repositoryId === bundle.source.repositoryId)) {
        throw new Error('The repository already has a plugin installed under a different ID')
      }
      return 'install'
    }
    if (!samePluginSource(bundle.source, prior.active.source)) throw new Error('Plugin ID or publisher conflicts with an existing installation')
    if (bundle.manifest.version === prior.active.manifest.version) {
      if (bundle.digest !== prior.active.digest) throw new Error('The published bytes changed at the installed version')
      return 'installed'
    }
    if (!gt(bundle.manifest.version, prior.active.manifest.version)) throw new Error('An update must use a newer plugin version')
    return 'update'
  }

  async inspect(context: object, url: unknown, updateId?: string, current = () => true, useCli = false): Promise<PluginPreview> {
    this.cancel(context)
    const controller = new AbortController()
    const review: Review = { controller, current }
    this.reviews.set(context, review)
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(REQUEST_TIME_MS)])
    try {
      await this.ready()
      signal.throwIfAborted()
      const release = await this.github.inspect(url, signal, useCli ? 'private' : 'public')
      const archive = await this.github.download(release, signal)
      const { manifest } = await readPluginArchive(archive, release.tag)
      signal.throwIfAborted()
      if (!review.current()) throw new Error('The plugin settings window changed')
      const bundle: VerifiedBundle = {
        source: { repositoryId: release.repositoryId, ownerId: release.ownerId, pluginId: manifest.id },
        publisher: release.publisher, repository: release.repository, url: release.url,
        manifest, tag: release.tag, digest: release.digest,
      }
      if (updateId !== undefined && updateId !== manifest.id) throw new Error('Choose a release for the plugin being updated')
      const prior = updateId === undefined ? this.get(manifest.id) : this.require(updateId)
      const action = this.action(bundle, prior)
      const display = { ...releaseInfo(bundle), account: release.account?.login, token: randomUUID(), action }
      review.preview = { display, gitHub: release, bundle, archive, expires: Date.now() + REVIEW_TIME_MS, priorDigest: prior?.active.digest ?? null }
      return display
    } catch (error) {
      if (this.reviews.get(context) === review) this.cancel(context)
      throw error
    }
  }

  confirm(context: object, token: string, current: () => boolean): Promise<InstalledPlugin[]> {
    const review = this.reviews.get(context)
    const preview = review?.preview
    if (!review || !preview || preview.display.token !== token || preview.expires < Date.now() || preview.display.action === 'installed') {
      return Promise.reject(new Error('Review the release again before confirming'))
    }
    // Claim the token synchronously before queuing. Cancel still aborts the recheck.
    delete review.preview
    const signal = AbortSignal.any([review.controller.signal, AbortSignal.timeout(REQUEST_TIME_MS)])
    return this.exclusive(async () => {
      const verifyReview = () => {
        signal.throwIfAborted()
        if (!current() || !review.current() || preview.expires < Date.now()) throw new Error('The plugin review expired')
      }
      verifyReview()
      const { bundle, archive } = preview
      const prior = this.get(bundle.source.pluginId)
      if ((prior?.active.digest ?? null) !== preview.priorDigest || this.action(bundle, prior) !== preview.display.action) {
        throw new Error('The installation changed. Review the release again')
      }
      const expected = preview.gitHub
      const release = await this.github.inspect(bundle.url, signal, expected.account)
      if (release.releaseId !== expected.releaseId || release.repositoryId !== expected.repositoryId || release.ownerId !== expected.ownerId ||
          release.tag !== expected.tag || release.assetId !== expected.assetId ||
          release.digest !== expected.digest || release.size !== expected.size ||
          release.publisher !== expected.publisher || release.repository !== expected.repository) {
        throw new Error('The GitHub release changed. Review the release again')
      }
      verifyReview()
      this.store.stage(bundle.digest, archive)
      this.store.save(withRelease(prior, bundle))
      return this.afterChange(bundle.source)
    }).finally(() => {
      if (this.reviews.get(context) === review) this.cancel(context)
    })
  }

  setEnabled(id: string, enabled: boolean, current: () => boolean) {
    return this.exclusive(async () => {
      const row = this.require(id)
      if (enabled) await verifyStored(this.store, row.active)
      if (!current()) throw new Error('The plugin settings window changed')
      this.store.save({ ...row, enabled, working: enabled || row.working })
      return this.afterChange(row.active.source)
    })
  }

  rollback(id: string, current: () => boolean) {
    return this.exclusive(async () => {
      const row = this.require(id)
      if (!row.previous || !samePluginSource(row.active.source, row.previous.source)) throw new Error('No verified rollback is available')
      await verifyStored(this.store, row.previous)
      if (!current()) throw new Error('The plugin settings window changed')
      // One rollback target. An incompatible or dormant candidate does not become a working fallback.
      this.store.save({ ...row, active: row.previous, previous: null, working: true })
      return this.afterChange(row.active.source)
    })
  }

  remove(id: string, current: () => boolean) {
    return this.exclusive(async () => {
      const row = this.require(id)
      if (!current()) throw new Error('The plugin settings window changed')
      this.store.remove(id)
      return this.afterChange(row.active.source)
    })
  }

  async view(id: string) {
    await this.ready()
    const row = this.require(id)
    if (!row.enabled) throw new Error('Plugin is disabled')
    const view = await verifyStored(this.store, row.active)
    const latest = this.require(id)
    if (!latest.enabled || latest.active.digest !== row.active.digest || !samePluginSource(latest.active.source, row.active.source)) {
      throw new Error('The plugin activation changed')
    }
    return view
  }

  private afterChange(source: PluginSource): InstalledPlugin[] {
    try {
      this.changed(source)
    } catch (error) {
      console.warn('[plugins] could not notify views of the installation change', error)
    }
    try {
      this.store.collect()
    } catch (error) {
      console.warn('[plugins] could not collect retired archives', error)
    }
    return listInstallations(this.store)
  }
}
