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
  // The fallback lets the same behavioral tests run against the parent implementation.
  const begin = (path = '/skill', invalidate = false) => {
    const keep = store.getState().keepDraft
    if (keep.length === 1) {
      const finish = keep(path)
      if (invalidate) finish(null)
      return finish
    }
    return (value: PublishDraft | null) =>
      (keep as unknown as (draft: PublishDraft | null, account: typeof account) => void)(
        value,
        account,
      )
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

  it.each([null, ''] as const)(
    'filters spent drafts while preserving explicit notes %j',
    (notes) => {
      const { store, keep } = setup()
      store.setState({ published: snapshot([draft()]) })
      keep(draft('/skill', notes))
      expect(store.getState().published?.drafts).toEqual(
        notes === null ? [] : [draft('/skill', '')],
      )
    },
  )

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
    const load = store.getState().load()
    keep(draft(), revision)
    const next = snapshot([draft('/skill', 'From disk')])
    next.mine!.storage.bytes = 50
    reads[0]!.resolve(next)
    await load
    expect(store.getState().published).toEqual(next)
  })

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
