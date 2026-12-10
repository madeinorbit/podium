import type { ClientRuntime } from '@podium/client-core/runtime-root'
import { lazy } from '@podium/mobx-helpers'
import { compareShallow, compareStructural, observable, runInAction } from 'mobx'
import { RelationBuckets } from './relations'
import { SHELL_RELATIONS, type ShellEntity, type ShellRows } from './shell-schema'
import { defineSource, type PoolSource } from './source-registry'
import type { Loaded } from './worklist/rollup'

/** Read-side attachment of the existing local shell control owners. */
export class ShellSource implements PoolSource<ShellEntity> {
  private readonly window = Object.defineProperties(
    {},
    {
      ...Object.fromEntries(
        ['view', 'paneA', 'selectedIssueId', 'selectedWorktree'].map((key) => [
          key,
          { enumerable: true, get: () => Reflect.get(this.runtime.ui, key) },
        ]),
      ),
      paletteOpen: { enumerable: true, get: () => this.runtime.palette.open },
      autoContinuePromptSessionId: {
        enumerable: true,
        get: () => this.runtime.autoContinueDialog.sessionId,
      },
    },
  ) as ShellRows['shellWindow']
  @lazy({ equals: compareShallow }) private get fileIds(): readonly string[] {
    return [...this.runtime.ui.fileTabs.keys()]
  }
  @lazy({ equals: compareShallow }) private get workspaceIds(): readonly string[] {
    return Object.keys(this.runtime.ui.workspaces)
  }
  // Each question follows only its own membership. Editing a workspace must
  // not rebuild the unchanged file list or wake its observers.
  private readonly screenCatalog = Object.defineProperties(
    {},
    {
      files: { enumerable: true, get: () => this.fileIds },
      workspaces: { enumerable: true, get: () => this.workspaceIds },
    },
  ) as ShellRows['shellCatalog']

  private readonly rows = observable.map<string, object>(undefined, { deep: false })
  private readonly orders = observable.map<ShellEntity, readonly string[]>(undefined, {
    deep: false,
  })
  private readonly relations = new RelationBuckets()
  private readonly stops: (() => void)[]
  private readonly source = defineSource({
    readById: this.readById.bind(this),
    release: this.release.bind(this),
  })
  readonly counts = { locals: 0 }

  constructor(
    private readonly runtime: Pick<
      ClientRuntime,
      'ui' | 'palette' | 'autoContinueDialog'
    >,
  ) {
    this.stops = []
    runInAction(() => this.catalog())
  }

  private change(entity: ShellEntity, id: string, next: object | undefined): void {
    const address = `${entity}:${id}`
    if (compareStructural(this.rows.get(address), next)) return
    if (next) this.rows.set(address, next)
    else this.rows.delete(address)
    const order = this.orders.get(entity) ?? []
    if (!next && order.includes(id))
      this.orders.set(
        entity,
        order.filter((key) => key !== id),
      )
    else if (next && !order.includes(id)) this.orders.set(entity, [...order, id])
    for (const relation of SHELL_RELATIONS) {
      if (relation.from !== entity) continue
      const value = next && Reflect.get(next, relation.key)
      const targets = typeof value === 'string' && value ? [value] : []
      this.relations.move(
        `${address}:${relation.name}`,
        id,
        targets,
        (target) => `${relation.to}:${target}:${relation.name}`,
      )
    }
  }
  private catalog(): void {
    this.change('shellCatalog', 'catalog', {
      files: this.orders.get('shellFile') ?? [],
      workspaces: this.orders.get('shellWorkspace') ?? [],
    })
  }
  read<E extends ShellEntity>(entity: E, id: string): Loaded<ShellRows[E]> {
    return this.source.read(entity, id) as Loaded<ShellRows[E]>
  }

  private readById<E extends ShellEntity>(entity: E, id: string): Loaded<ShellRows[E]> {
    if (entity === 'shellWindow') return this.window as ShellRows[E]
    if (entity === 'shellFile') return this.runtime.ui.fileTabs.get(id) as ShellRows[E] | undefined
    if (entity === 'shellWorkspace')
      return this.runtime.ui.workspaces[id] as ShellRows[E] | undefined
    if (entity === 'shellCatalog') return this.screenCatalog as ShellRows[E]
    return this.rows.get(`${entity}:${id}`) as ShellRows[E] | undefined
  }
  related(entity: string, id: string, name: string): readonly string[] {
    if (entity === 'issue' && name === 'files')
      return [...this.runtime.ui.fileTabs.values()]
        .filter((file) => file.issueId === id)
        .map((file) => file.id)
    const relation = SHELL_RELATIONS.find((value) => value.from === entity && value.name === name)
    return relation ? this.relations.many(`${relation.to}:${id}:${name}`) : []
  }
  dispose(): void {
    this.source.dispose()
  }

  private release(): void {
    for (const stop of this.stops) stop()
    runInAction(() => {
      this.rows.clear()
      this.orders.clear()
      this.relations.clear()
    })
  }
}
