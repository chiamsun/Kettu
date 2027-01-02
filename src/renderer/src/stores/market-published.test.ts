import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { HostRequest } from '@renderer/lib/host'
import type { MarketPublished, PublishDraft, PublishDraftEdits } from '@shared/market-publish'

vi.mock('@renderer/components/ui/toast', () => ({ toast: vi.fn() }))
vi.mock('@renderer/lib/i18n', () => ({ i18n: { t: (key: string) => key } }))
vi.mock('@renderer/stores/view', () => ({ openMarketplace: vi.fn() }))

import { toast } from '@renderer/components/ui/toast'
import { createPublishedStore, marketPublishedChanged, publishedStore } from './market-published'

const account = { name: 'Me', email: 'me@example.com' }
const other = { name: 'Other', email: 'other@example.com' }
const edits: PublishDraftEdits = {
  language: 'en',
  name: 'Name',
  description: 'Description',
  locales: {},
  about: null,
  categories: null,
  notes: 'New notes',
  visibility: null,
  updatedAt: 1,
}
const draft = (path = '/skill', notes: string | null = 'New notes'): PublishDraft => ({
  id: path,
  path,
  manifest: { name: 'Name', slug: 'skill', description: '', kind: 'skill', version: '1.1.0' },
  listingId: 'listing',
  sessionId: null,
  sessionTitle: null,
  agentId: null,
  createdAt: 1,
  error: null,
  problems: [],
  edits: { ...edits, notes, unsaved: {} },
})
const snapshot = (drafts: PublishDraft[] = []): MarketPublished => ({
  account,
  mine: { publisher: null, listings: [], storage: { bytes: 0, limit: 1 } },
  drafts,
  origins: {},
  error: null,
})
function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: Error) => void
  const promise = new Promise<T>((yes, no) => {
    resolve = yes
    reject = no
  })
  return { promise, resolve, reject }
}
function setup() {
  const reads: ReturnType<typeof deferred<MarketPublished>>[] = []
  const accounts: ReturnType<typeof deferred<{ account: typeof account | null }>>[] = []
  const request = vi.fn((method: string) => {
    if (method === 'market.account') {
      const pending = deferred<{ account: typeof account | null }>()
      accounts.push(pending)
      return pending.promise
    }
    const pending = deferred<MarketPublished>()
    reads.push(pending)
    return pending.promise
  }) as unknown as HostRequest
  const store = createPublishedStore(request)
  store.setState({ account, published: snapshot(), settled: true })
  const begin = (path = '/skill', invalidate = false) => {
    const finish = store.getState().keepDraft(path)
    if (invalidate) finish(null)
    return finish
  }
  const keep = (value: PublishDraft | null, revision = begin(value?.path)) => revision(value)
  return { store, reads, accounts, begin, keep, request }
}

beforeEach(() => vi.clearAllMocks())

describe('published draft cache ordering and account isolation', () => {
  it('keeps a concurrent load alive, including listings and refusal notices', async () => {
    const { store, reads, begin, keep } = setup()
    const load = store.getState().load()
    keep(draft(), begin())
    expect(store.getState().loading).toBe(true)
    const next = snapshot()
    next.mine!.listings = [
      { id: 'new', name: 'New listing', versions: [{ version: '1.1.0', status: 'refused' }] },
    ] as never
    reads[0]!.resolve(next)
    await load
    expect(store.getState().published?.mine?.listings[0]?.id).toBe('new')
    expect(store.getState().published?.drafts).toEqual([draft()])
    expect(store.getState().loading).toBe(false)
    expect(toast).toHaveBeenCalledOnce()
  })

  it.each([null, '', '   '] as const)('filters a spent draft with notes %j', (notes) => {
    const { store, keep } = setup()
    store.setState({ published: snapshot([draft()]) })
    keep(draft('/skill', notes))
    expect(store.getState().published?.drafts).toEqual([])
  })

  it('places the latest draft first without duplicates', () => {
    const { store, keep } = setup()
    store.setState({ published: snapshot([draft('/old'), draft('/skill')]) })
    keep(draft())
    expect(store.getState().published?.drafts.map((item) => item.path)).toEqual(['/skill', '/old'])
  })

  it('ignores null responses, missing snapshots and another account', () => {
    const { store, keep, begin } = setup()
    keep(null)
    const previous = begin()
    store.setState({ account: other, published: { ...snapshot(), account: other } })
    previous(draft())
    expect(store.getState().published?.drafts).toEqual([])
    store.setState({ account, published: null })
    keep(draft())
    expect(store.getState().published).toBeNull()
  })

  it('does not replace a newer save with an older response', () => {
    const { store, begin, keep } = setup()
    const old = begin()
    const latest = begin()
    keep(draft('/skill', 'Newest'), latest)
    keep(draft('/skill', 'Stale'), old)
    expect(store.getState().published?.drafts[0]?.edits?.notes).toBe('Newest')
  })

  it('protects both saved and consumed drafts from an older load', async () => {
    const { store, reads, begin, keep } = setup()
    const load = store.getState().load()
    keep(draft('/skill', 'Newest'), begin())
    keep(draft('/spent', null), begin('/spent'))
    reads[0]!.resolve(snapshot([draft('/skill', 'Stale'), draft('/spent')]))
    await load
    expect(store.getState().published?.drafts).toEqual([draft('/skill', 'Newest')])
  })

  it('accepts a load issued after saving, including newer listing data', async () => {
    const { store, reads, begin, keep } = setup()
    const revision = begin()
    keep(draft(), revision)
    const load = store.getState().load()
    const next = snapshot([draft('/skill', 'From disk')])
    next.mine!.storage.bytes = 50
    reads[0]!.resolve(next)
    await load
    expect(store.getState().published).toEqual(next)
  })

  it.each(['Newest', '', null] as const)(
    'preserves completed notes %j against a refresh started during the save',
    async (notes) => {
      const { store, reads, begin, keep } = setup()
      store.setState({ published: snapshot([draft('/skill', 'Old notes'), draft('/other')]) })
      const saving = begin()
      const load = store.getState().load()
      keep(draft('/skill', notes), saving)
      const next = snapshot([draft('/skill', 'Stale disk notes'), draft('/other', 'Refreshed')])
      next.mine!.storage.bytes = 50
      reads[0]!.resolve(next)
      await load
      expect(store.getState().published?.drafts).toEqual([
        ...(notes?.trim() ? [draft('/skill', notes)] : []),
        draft('/other', 'Refreshed'),
      ])
      expect(store.getState().published?.mine?.storage.bytes).toBe(50)
      expect(store.getState().loading).toBe(false)
    },
  )

  it('keeps the newest save when responses straddle a stale refresh', async () => {
    const { store, reads, begin, keep } = setup()
    const older = begin()
    const newer = begin()
    const load = store.getState().load()
    keep(draft('/skill', 'Newest'), newer)
    reads[0]!.resolve(snapshot([draft('/skill', 'Stale disk notes')]))
    await load
    keep(draft('/skill', 'Older save'), older)
    expect(store.getState().published?.drafts).toEqual([draft('/skill', 'Newest')])
  })

  it('rejects a pending save after published reads switch accounts and back', async () => {
    const { store, reads, begin, keep } = setup()
    const saving = begin()
    const leave = store.getState().load()
    reads[0]!.resolve({ ...snapshot(), account: other })
    await leave
    const back = store.getState().load()
    reads[1]!.resolve(snapshot())
    await back
    keep(draft('/skill', 'From the earlier sign-in'), saving)
    expect(store.getState().published?.drafts).toEqual([])
  })

  it('retains pending edits across stale reads without inventing a host draft', async () => {
    const { store, reads } = setup()
    const finish = store.getState().keepDraft('/skill', edits)
    const load = store.getState().load()
    reads[0]!.resolve(snapshot([draft('/skill', 'Stale disk notes')]))
    await load
    expect(store.getState().draftEdits('/skill')).toEqual(edits)
    expect(store.getState().published?.drafts).toEqual([])
    finish(draft())
    expect(store.getState().draftEdits('/skill')).toBeUndefined()
    expect(store.getState().published?.drafts).toEqual([draft()])
  })

  it.each(['account', 'published'])(
    'clears pending edits on an account change observed through %s',
    async (method) => {
      const { store, reads, accounts } = setup()
      const finish = store.getState().keepDraft('/skill', edits)
      const change = method === 'account' ? store.getState().loadAccount() : store.getState().load()
      if (method === 'account') accounts[0]!.resolve({ account: other })
      else reads[0]!.resolve({ ...snapshot(), account: other })
      await change
      expect(store.getState().draftEdits('/skill')).toBeUndefined()
      finish(draft())
      expect(store.getState().published?.drafts ?? []).toEqual([])
    },
  )

  it.each(['publish', 'discard'])('invalidates a pending save after %s', () => {
    const { store, begin, keep } = setup()
    const pending = begin()
    begin('/skill', true)
    keep(draft(), pending)
    expect(store.getState().published?.drafts).toEqual([])
  })

  it('rejects a save from an earlier sign-in even after the account returns', async () => {
    const { store, begin, keep, accounts } = setup()
    const pending = begin()
    const leave = store.getState().loadAccount()
    accounts[0]!.resolve({ account: null })
    await leave
    store.setState({ account, published: snapshot() })
    keep(draft(), pending)
    expect(store.getState().published?.drafts).toEqual([])
  })

  it('invalidates pending edits after notified logout and re-sign-in', async () => {
    let next: MarketPublished = { ...snapshot(), account: null }
    const request = vi.fn(async () => next) as unknown as HostRequest
    const store = publishedStore('notified-account-cycle-review6', request)
    store.setState({ account, published: snapshot(), settled: true })
    const finish = store.getState().keepDraft('/skill', edits)
    marketPublishedChanged('notified-account-cycle-review6')
    await vi.waitFor(() => expect(store.getState().account).toBeNull())
    next = snapshot()
    marketPublishedChanged('notified-account-cycle-review6')
    await vi.waitFor(() => expect(store.getState().account).toEqual(account))
    finish(draft('/skill', 'From before logout'))
    expect(store.getState().published?.drafts).toEqual([])
    expect(store.getState().draftEdits('/skill')).toBeUndefined()
  })
})

describe('published read settlement', () => {
  it.each(['success', 'failure'])(
    'settles an initial %s after a newer null account answer',
    async (result) => {
      const { store, reads, accounts } = setup()
      store.setState({ account: undefined, published: null, settled: false })
      const load = store.getState().load()
      const check = store.getState().loadAccount()
      accounts[0]!.resolve({ account: null })
      await check
      if (result === 'success') reads[0]!.resolve(snapshot())
      else reads[0]!.reject(new Error('offline'))
      await load
      expect(store.getState()).toMatchObject({
        account: null,
        published: null,
        loading: false,
        settled: true,
      })
    },
  )

  it('retries a failed initial snapshot on a host change notification', async () => {
    const request = vi.fn(async () => snapshot()) as unknown as HostRequest
    const hostId = 'failed-initial-published-read'
    const store = publishedStore(hostId, request)
    store.setState({ published: null, settled: true, loading: false })
    marketPublishedChanged(hostId)
    await Promise.resolve()
    expect(request).toHaveBeenCalledWith('market.published', undefined)
  })
})
