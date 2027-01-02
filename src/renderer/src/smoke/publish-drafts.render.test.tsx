// What the publish page writes, checked by the requests it makes: a README draft goes only to the
// language it was written for, and the folder's draft keeps only what is not on the listing yet.

import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { PublishPlan } from '@shared/agent-host'
import {
  LISTING_LINE_CHARS,
  type MarketPublished,
  type MineListing,
  type PublishDraft,
  type PublishDraftEdits,
} from '@shared/market-publish'
import { applyLanguage } from '@renderer/lib/i18n'
import type { HostRequest } from '@renderer/lib/host'
import { endPublishFlow, openPublishReview } from '@renderer/features/marketplace/publish-flow'
import { PublishReviewPage } from '@renderer/features/marketplace/publish-review'
import { publishIdOf } from '@renderer/features/marketplace/published-keys'
import {
  getPublishFlow,
  usePublishFlow,
  type PublishFlow,
} from '@renderer/features/marketplace/publish-flow'
import { usePublishReview } from '@renderer/features/marketplace/publish-review-state'
import { MarketPublishEntry } from '@renderer/features/session/entries/market-publish-entry'
import { useThreadsStore } from '@renderer/stores/threads'
import { goBack, openSession, useViewStore } from '@renderer/stores/view'
import { useSessionsStore } from '@renderer/stores/sessions'
import { HostScopeContext, LOCAL_SCOPE } from '@renderer/stores/host-scope'
import { publishedStore, type PublishedStoreHook } from '@renderer/stores/market-published'
import { seedStores, settle } from './fixtures'

const FOLDER = '/Users/me/skills/pr-description'
const LISTING = 'abcdefghij'
const ACCOUNT = { name: 'Me', email: 'me@example.com' }

const listing: MineListing = {
  id: LISTING,
  handle: 'me',
  slug: 'pr-description',
  name: 'PR description',
  kind: 'skill',
  description: 'Writes a pull request description',
  about: 'The README on the listing',
  language: 'en',
  locales: { 'zh-CN': { name: 'PR 描述', description: '写 PR 描述', readme: '上架的说明' } },
  categories: ['coding'],
  examples: [],
  homepage: null,
  license: null,
  visibility: 'public',
  official: false,
  current: '1.0.0',
  versions: [],
  installs: { total: 0, week: 0, days: [] },
  takenDown: null,
  createdAt: '2026-12-01T00:00:00.000Z',
  updatedAt: '2026-12-01T00:00:00.000Z',
}

const plan: PublishPlan = {
  ask: {
    action: 'publish',
    item: {
      name: 'PR description',
      slug: 'pr-description',
      kind: 'skill',
      harness: null,
      description: 'Writes a pull request description',
    },
    listingId: LISTING,
    version: '1.1.0',
    previous: '1.0.0',
    installs: 0,
    visibility: 'public',
    notes: null,
    adds: [],
    runs: [],
    manifest: 'SKILL.md',
    folder: '~/skills/pr-description',
    path: FOLDER,
    files: [{ path: 'SKILL.md', size: 2048 }],
    bytes: 2048,
    changes: null,
    publisher: null,
  },
  about: '',
  problems: [],
}

const oldEdits: PublishDraftEdits = {
  language: 'en',
  name: 'PR description',
  description: 'Writes a pull request description',
  locales: {},
  about: 'A stale README',
  categories: null,
  notes: null,
  visibility: null,
  updatedAt: 1,
}

let answers: Record<string, (params: never) => unknown> = {}
let requests: { method: string; params: unknown }[] = []
let hosts = 0
let flow: string | null = null
let activeStore: PublishedStoreHook
let activePublished: MarketPublished
let activeHost: string

const request = ((method: string, params: unknown) => {
  requests.push({ method, params })
  const answer = answers[method]
  // As in the smoke tests' page, what no test answers stays pending.
  return answer ? Promise.resolve().then(() => answer(params as never)) : new Promise(() => {})
}) as HostRequest

const sent = (method: string) =>
  requests.filter((each) => each.method === method).map((each) => each.params)

async function openPage(
  edits?: PublishDraftEdits,
  open = plan,
  pending?: Promise<MarketPublished>,
  draftId: string | null = null,
): Promise<() => void> {
  const published: MarketPublished = {
    account: ACCOUNT,
    mine: { publisher: null, listings: [listing], storage: { bytes: 0, limit: 1 } },
    error: null,
    drafts: edits
      ? [
          {
            id: 'draft-1',
            path: FOLDER,
            manifest: {
              slug: 'pr-description',
              name: 'PR description',
              kind: 'skill',
              description: '',
              version: '1.1.0',
            },
            listingId: LISTING,
            sessionId: null,
            sessionTitle: null,
            agentId: null,
            createdAt: 1,
            error: null,
            problems: [],
            edits,
          },
        ]
      : [],
    origins: {},
  }
  const hostId = `publish-drafts-${++hosts}`
  activeStore = publishedStore(hostId, request)
  activeStore.setState({ account: ACCOUNT, published: pending ? null : published })
  activePublished = published
  activeHost = hostId
  answers['market.published'] = () => pending ?? published
  const id = openPublishReview({ folder: FOLDER, label: null, draftId, plan: open })
  flow = id
  const page = render(
    <HostScopeContext.Provider value={{ ...LOCAL_SCOPE, hostId, request }}>
      <PublishReviewPage id={id} back={() => {}} />
    </HostScopeContext.Provider>,
  )
  await settle()
  return () => page.unmount()
}

async function click(role: string, name: string | RegExp): Promise<void> {
  const target = screen.getByRole(role, { name })
  await act(async () => fireEvent.click(target))
  await settle()
}

async function pickLanguage(name: RegExp): Promise<void> {
  // The picker is named by the language the page shows.
  await click('button', /^(English|简体中文)$/)
  await click('menuitemradio', name)
}

async function typeReadme(value: string): Promise<void> {
  await click('button', 'README')
  await act(async () => {
    fireEvent.change(screen.getByRole('textbox', { name: 'README' }), { target: { value } })
  })
}

async function typeIn(field: 'Name' | 'One-liner', value: string): Promise<HTMLElement> {
  await click('button', field)
  const input = screen.getByRole('textbox', { name: field })
  await act(async () => fireEvent.change(input, { target: { value } }))
  return input
}

async function press(target: HTMLElement, key: string): Promise<void> {
  await act(async () => fireEvent.keyDown(target, { key }))
  await settle()
}

const lastUnsaved = () =>
  (sent('market.saveDraftEdits').at(-1) as { edits: PublishDraftEdits } | undefined)?.edits.unsaved

/** Past the pause the page waits for before it saves the folder's draft. */
const pause = () => act(() => new Promise((resolve) => setTimeout(resolve, 800)))

beforeEach(() => {
  answers = {
    'market.saveDraftEdits': (params) => ({
      id: 'saved-draft',
      ...(params as Pick<PublishDraft, 'path' | 'listingId' | 'manifest' | 'edits'>),
      sessionId: null,
      sessionTitle: null,
      agentId: null,
      createdAt: 1,
      error: null,
      problems: [],
    }),
  }
  requests = []
  applyLanguage('en')
  seedStores()
})
afterEach(() => {
  cleanup()
  if (flow) endPublishFlow(flow)
  flow = null
})

describe('a README draft an agent wrote', () => {
  it('stays with its language when the language changes while it is written', async () => {
    let finish: (written: { readme: string }) => void = () => {}
    answers['market.writeListing'] = () =>
      new Promise((resolve) => {
        finish = resolve
      })
    answers['market.updateListing'] = () => listing
    const about = listing.about
    listing.about = ''
    try {
      await openPage()
      await click('button', 'Let an agent write the description')
      expect(sent('market.writeListing')).toMatchObject([{ task: 'readme', language: 'en' }])

      await pickLanguage(/简体中文/)
      await act(async () => finish({ readme: 'Written in English' }))
      await settle()
      expect(screen.queryByRole('button', { name: 'Adopt' })).toBeNull()

      await pickLanguage(/English/)
      await click('button', 'Adopt')
      expect(sent('market.updateListing')).toEqual([
        { id: LISTING, change: { about: 'Written in English' } },
      ])
      expect(sent('market.writeListingText')).toEqual([])
    } finally {
      listing.about = about
    }
  })
})

describe('the draft of a listing whose edits save at once', () => {
  it('is not made for a change that is on the listing', async () => {
    answers['market.updateListing'] = () => listing
    await openPage()
    await typeReadme('A better README')
    await click('button', 'Confirm')
    await pause()
    expect(sent('market.updateListing')).toEqual([
      { id: LISTING, change: { about: 'A better README' } },
    ])
    expect(sent('market.saveDraftEdits')).toEqual([])
  })

  it('keeps the notes alone, without the listing’s fields', async () => {
    answers['market.updateListing'] = () => listing
    await openPage()
    await typeReadme('A better README')
    await click('button', 'Confirm')
    await click('button', 'Publish 1.1.0')
    await act(async () => {
      fireEvent.change(screen.getByRole('textbox', { name: 'What changed' }), {
        target: { value: 'Faster' },
      })
    })
    await pause()
    expect(sent('market.saveDraftEdits').at(-1)).toMatchObject({
      edits: { notes: 'Faster', about: null, categories: null, locales: {}, unsaved: {} },
    })
  })

  it('keeps a change whose save fails after the page closed', async () => {
    let fail: (error: Error) => void = () => {}
    answers['market.updateListing'] = () =>
      new Promise((_, reject) => {
        fail = reject
      })
    const close = await openPage()
    await typeReadme('A better README')
    await click('button', 'Confirm')
    close()
    endPublishFlow(flow!)
    fail(new Error('offline'))
    await settle()
    expect(sent('market.saveDraftEdits').at(-1)).toMatchObject({
      path: FOLDER,
      edits: { notes: null, about: null, unsaved: { about: 'A better README' } },
    })
  })

  it('opens again with the listing’s fields, and only a failed change over them', async () => {
    const close = await openPage(oldEdits)
    expect(document.body.textContent).not.toContain('A stale README')
    close()
    endPublishFlow(flow!)
    await openPage({ ...oldEdits, about: null, unsaved: { about: 'A README not saved' } })
    expect(document.body.textContent).toContain('A README not saved')
  })
})

describe('a name or one-liner that is left empty, cancelled or too long', () => {
  it.each([
    ['Name', 'Enter'],
    ['Name', 'Escape'],
    ['One-liner', 'Enter'],
    ['One-liner', 'Escape'],
  ] as const)('%s left empty with %s is the listing’s again', async (field, key) => {
    await openPage()
    const input = await typeIn(field, '')
    await pause()
    await press(input, key)
    await pause()
    expect(screen.queryByRole('textbox', { name: field })).toBeNull()
    expect(document.body.textContent).toContain(listing.name)
    expect(document.body.textContent).toContain(listing.description)
    expect(lastUnsaved() ?? {}).toEqual({})
    expect(sent('market.updateListing')).toEqual([])
  })

  it('takes a cancelled line out of the draft before the page closes', async () => {
    const close = await openPage()
    const input = await typeIn('One-liner', 'Half a thou')
    await pause()
    expect(lastUnsaved()).toEqual({ description: 'Half a thou' })
    await press(input, 'Escape')
    close()
    expect(lastUnsaved()).toEqual({})
    expect(sent('market.updateListing')).toEqual([])
  })

  it('goes back to an earlier change that is not on the listing', async () => {
    await openPage({ ...oldEdits, about: null, unsaved: { description: 'Not saved yet' } })
    await press(await typeIn('One-liner', 'Something else'), 'Escape')
    expect(document.body.textContent).toContain('Not saved yet')
    await pause()
    expect(lastUnsaved() ?? { description: 'Not saved yet' }).toEqual({
      description: 'Not saved yet',
    })
  })

  it('leaves another language as the listing has it', async () => {
    await openPage()
    await pickLanguage(/简体中文/)
    await press(await typeIn('One-liner', ''), 'Enter')
    await pause()
    expect(document.body.textContent).toContain('写 PR 描述')
    expect(lastUnsaved() ?? {}).toEqual({})
    expect(sent('market.writeListingText')).toEqual([])
  })

  it('keeps a line that is too long in the draft', async () => {
    const long = 'x'.repeat(LISTING_LINE_CHARS + 1)
    await openPage()
    await press(await typeIn('One-liner', long), 'Enter')
    await pause()
    expect(lastUnsaved()).toEqual({ description: long })
    expect(sent('market.updateListing')).toEqual([])
  })
})

describe('the README of a first publish', () => {
  const first: PublishPlan = {
    ...plan,
    ask: { ...plan.ask!, listingId: null, previous: null, version: '1.0.0' },
    about: 'The README in the folder',
  }

  it('is read only in another language than its own', async () => {
    await openPage(undefined, first)
    await pickLanguage(/简体中文/)
    expect(document.body.textContent).toContain('The README in the folder')
    expect(screen.queryByRole('button', { name: 'README' })).toBeNull()
    await pickLanguage(/English/)
    expect(screen.getByRole('button', { name: 'README' })).toBeTruthy()
  })

  it('is written in its own language from any of them', async () => {
    answers['market.writeListing'] = () => ({ category: 'coding' })
    await openPage(undefined, { ...first, about: '' })
    await settle()
    await pickLanguage(/简体中文/)
    await click('button', 'Let an agent write the description')
    expect(sent('market.writeListing').at(-1)).toMatchObject({ task: 'readme', language: 'en' })
  })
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

const firstPublish: PublishPlan = {
  ...plan,
  ask: { ...plan.ask!, listingId: null, previous: null, version: '1.0.0' },
  about: 'The README in the folder',
}

// Uses the same subscribed flow and production review hook as ReviewBody, exposing readiness
// and notes while the real page's publish panel is disabled during the initial read.
function ReviewControls({ id, leave }: { id: string; leave?: () => void }) {
  const current = usePublishFlow(id)
  return current ? <ControlsBody current={current} leave={leave} /> : null
}

function ControlsBody({ current, leave = () => {} }: { current: PublishFlow; leave?: () => void }) {
  const review = usePublishReview(current, { leave, published() {} })
  return (
    <>
      <input
        aria-label="Review notes"
        value={review.notes}
        onChange={(event) => review.writeNotes(event.target.value)}
      />
      <button disabled={!review.ready} onClick={() => void review.publish()}>
        Send version
      </button>
      <output aria-label="Visibility">{review.visibility}</output>
      <output aria-label="Fixes">{JSON.stringify(review.settles)}</output>
      <output aria-label="Version">{review.version}</output>
      <button onClick={() => void review.discardDraft()}>Discard draft</button>
    </>
  )
}

function controls(id = flow!, leave?: () => void) {
  return render(
    <HostScopeContext.Provider value={{ ...LOCAL_SCOPE, hostId: activeHost, request }}>
      <ReviewControls id={id} leave={leave} />
    </HostScopeContext.Provider>,
  )
}

async function writeNotes(value: string) {
  await act(async () =>
    fireEvent.change(screen.getByRole('textbox', { name: 'Review notes' }), { target: { value } }),
  )
  await settle()
}

describe('#14974 release notes and initial draft reads', () => {
  it.each([
    { wait: false, cached: true, notes: 'Latest release notes' },
    { wait: true, cached: true, notes: 'Latest release notes' },
    { wait: false, cached: false, notes: 'First release notes' },
    { wait: true, cached: true, notes: '' },
  ])('keeps notes through Back and card reopen: %j', async ({ wait, cached, notes }) => {
    const close = await openPage(cached ? { ...oldEdits, notes: 'Older disk notes' } : undefined)
    close()
    endPublishFlow(flow!)
    const sessionId = 'running'
    const entryId = 'back-reopen-entry'
    useThreadsStore.setState({
      replicas: {
        [sessionId]: {
          state: {
            byId: {
              [entryId]: {
                ...plan.ask!,
                id: entryId,
                kind: 'market_publish',
                outcome: null,
                notes: 'Agent notes',
              },
            },
          },
        },
      },
    } as never)
    openSession(sessionId, useSessionsStore.getState().byId[sessionId]!.projectPath)
    const save = deferred<PublishDraft>()
    let saved = false
    answers['market.saveDraftEdits'] = () =>
      save.promise.then((draft) => {
        saved = true
        return draft
      })
    answers['market.checkFolder'] = () => plan
    answers['market.answerPublish'] = () => ({})
    function Navigation() {
      const main = useViewStore((state) => state.main)
      if (main.kind === 'marketplace' && main.item) {
        const id = publishIdOf(main.item)!
        return <PublishReviewPage id={id} back={() => goBack(() => true)} />
      }
      return <MarketPublishEntry sessionId={sessionId} entryId={entryId} agentName="Publisher" />
    }
    render(
      <HostScopeContext.Provider value={{ ...LOCAL_SCOPE, hostId: activeHost, request }}>
        <Navigation />
      </HostScopeContext.Provider>,
    )
    await click('button', 'Take a look')
    const first = useViewStore.getState().main
    expect(first.kind).toBe('marketplace')
    const firstId = publishIdOf((first as { item: string }).item)!
    flow = firstId
    await click('button', 'Publish 1.1.0')
    await act(async () => {
      fireEvent.change(screen.getByRole('textbox', { name: 'What changed' }), {
        target: { value: notes },
      })
    })
    await click('button', 'Cancel')
    if (wait) await pause()
    // The page's Back link is labelled by its Publish destination.
    await click('button', 'Publish')
    expect(getPublishFlow(firstId)).toBeNull()
    expect(useViewStore.getState().main).toMatchObject({ kind: 'session', sessionId })
    expect(sent('market.saveDraftEdits').length).toBeGreaterThan(0)
    await click('button', 'Take a look')
    const reopened = useViewStore.getState().main
    flow = publishIdOf((reopened as { item: string }).item)!
    expect(flow).not.toBe(firstId)
    await click('button', 'Publish 1.1.0')
    expect(
      (screen.getByRole('textbox', { name: 'What changed' }) as HTMLTextAreaElement).value,
    ).toBe(notes)
    expect(saved).toBe(false)
    await act(async () => {
      fireEvent.click(
        within(screen.getByRole('dialog')).getByRole('button', { name: 'Publish 1.1.0' }),
      )
    })
    await settle()
    expect(sent('market.answerPublish').at(-1)).toMatchObject({
      sessionId,
      entryId,
      decision: 'confirm',
      notes,
    })
    expect(saved).toBe(false)
    const payload = sent('market.saveDraftEdits').at(-1) as Pick<PublishDraft, 'edits'>
    const draft = {
      id: 'saved-after-publish',
      path: FOLDER,
      manifest: {
        slug: 'pr-description',
        name: 'PR description',
        kind: 'skill' as const,
        version: '1.1.0',
        description: '',
      },
      listingId: LISTING,
      sessionId: null,
      sessionTitle: null,
      agentId: null,
      createdAt: 1,
      error: null,
      problems: [],
      ...payload,
    }
    await act(async () => save.resolve(draft))
  })

  it.each([
    { edit: undefined, saved: undefined },
    { edit: '', saved: undefined },
    { edit: undefined, saved: '' },
    { edit: undefined, saved: 'Stale disk notes' },
    { edit: undefined, saved: '   ' },
  ] as const)(
    'carries ReadyCard notes through checkFolder and publish: %j',
    async ({ edit, saved }) => {
      const close = await openPage(saved === undefined ? undefined : { ...oldEdits, notes: saved })
      close()
      endPublishFlow(flow!)
      flow = null
      const sessionId = 'notes-session'
      const entryId = 'publish-entry'
      useThreadsStore.setState({
        replicas: {
          [sessionId]: {
            state: {
              byId: {
                [entryId]: {
                  ...plan.ask!,
                  id: entryId,
                  kind: 'market_publish',
                  outcome: null,
                  notes: 'Notes from the agent',
                },
              },
            },
          },
        },
      } as never)
      const card = render(
        <MarketPublishEntry sessionId={sessionId} entryId={entryId} agentName="Publisher" />,
      )
      await click('button', 'Take a look')
      const main = useViewStore.getState().main
      expect(main.kind).toBe('marketplace')
      const id = (main as { item: string }).item.replace(/^publish:/, '')
      // Resolve the ID from the production view key, whose prefix is intentionally opaque here.
      const opened =
        getPublishFlow(id) ?? getPublishFlow((main as { item: string }).item.split('/').at(-1)!)
      expect(opened?.agentAsk?.notes).toBe('Notes from the agent')
      flow = opened!.id
      card.unmount()
      answers['market.checkFolder'] = () => plan
      answers['market.answerPublish'] = () => ({})
      controls()
      await settle()
      expect(sent('market.checkFolder')).toMatchObject([{ path: FOLDER }])
      expect(
        (screen.getByRole('textbox', { name: 'Review notes' }) as HTMLInputElement).value,
      ).toBe('Notes from the agent')
      if (edit !== undefined) await writeNotes(edit)
      await click('button', 'Send version')
      expect(sent('market.answerPublish').at(-1)).toMatchObject({
        sessionId,
        entryId,
        decision: 'confirm',
        notes: edit ?? 'Notes from the agent',
      })
    },
  )

  it.each(['success', 'failure'])(
    'starts its own draft read and enables Publish after %s',
    async (result) => {
      const pending = deferred<MarketPublished>()
      await openPage(undefined, plan, pending.promise)
      expect(sent('market.published')).toHaveLength(1)
      expect(
        (screen.getByRole('button', { name: 'Publish 1.1.0' }) as HTMLButtonElement).disabled,
      ).toBe(true)
      await act(async () => {
        if (result === 'success') pending.resolve(activePublished)
        else pending.reject(new Error('offline'))
      })
      await settle()
      expect(activeStore.getState().settled).toBe(true)
      expect(
        (screen.getByRole('button', { name: 'Publish 1.1.0' }) as HTMLButtonElement).disabled,
      ).toBe(false)
      await pause()
      expect(sent('market.published')).toHaveLength(1)
    },
  )

  it('waits for disk fields and then saves the current notes without a stale closure', async () => {
    const pending = deferred<MarketPublished>()
    const saved = {
      ...oldEdits,
      about: 'Disk README',
      categories: ['coding'],
      fixes: ['issue'],
      version: '1.0.0',
      visibility: 'link' as const,
    }
    const close = await openPage(saved, firstPublish, pending.promise)
    close()
    const mounted = controls()
    await writeNotes('Initial edit')
    await pause()
    await writeNotes('Newest edit')
    await pause()
    expect(sent('market.saveDraftEdits')).toEqual([])
    await act(async () => pending.resolve(activePublished))
    await pause()
    expect(sent('market.saveDraftEdits')).toHaveLength(1)
    expect(sent('market.saveDraftEdits')[0]).toMatchObject({
      edits: {
        about: 'Disk README',
        categories: ['coding'],
        fixes: ['issue'],
        version: '1.0.0',
        visibility: 'link',
        notes: 'Newest edit',
      },
    })
    expect(screen.getByLabelText('Visibility').textContent).toBe('link')
    mounted.unmount()
    expect(sent('market.saveDraftEdits')).toHaveLength(1)
  })

  it('keeps a pending edit in the flow on unmount and saves it after reopening', async () => {
    const pending = deferred<MarketPublished>()
    const close = await openPage(oldEdits, firstPublish, pending.promise)
    close()
    const mounted = controls()
    await writeNotes('Before closing')
    mounted.unmount()
    await act(async () => pending.resolve(activePublished))
    await pause()
    expect(sent('market.saveDraftEdits')).toEqual([])
    controls()
    await pause()
    expect(sent('market.saveDraftEdits').at(-1)).toMatchObject({
      edits: { notes: 'Before closing', about: oldEdits.about },
    })
  })

  it('retries a failed snapshot after a new edit without looping on failure', async () => {
    const pending = deferred<MarketPublished>()
    const close = await openPage(undefined, firstPublish, pending.promise)
    close()
    controls()
    await act(async () => pending.reject(new Error('offline')))
    await pause()
    expect(sent('market.published')).toHaveLength(1)
    answers['market.published'] = () => activePublished
    await writeNotes('Try again')
    await pause()
    expect(sent('market.published')).toHaveLength(2)
    expect(sent('market.saveDraftEdits').at(-1)).toMatchObject({ edits: { notes: 'Try again' } })
  })

  it('publishes the reopened flow notes before a delayed draft save is acknowledged', async () => {
    const pending = deferred<MarketPublished>()
    const save = deferred<PublishDraft>()
    answers['market.saveDraftEdits'] = () => save.promise
    answers['market.publishFolder'] = () => listing
    const close = await openPage({ ...oldEdits, notes: 'Older disk notes' }, plan, pending.promise)
    close()
    const mounted = controls()
    await writeNotes('Latest release notes')
    mounted.unmount()
    await act(async () => pending.resolve(activePublished))
    controls()
    await pause()
    expect(sent('market.saveDraftEdits')).toHaveLength(1)
    await click('button', 'Send version')
    expect(sent('market.publishFolder').at(-1)).toMatchObject({ notes: 'Latest release notes' })
  })
})

describe('first publish cancellation and draft cleanup', () => {
  it('leaves after discarding and refreshing even when the page follows flow removal', async () => {
    const refresh = deferred<MarketPublished>()
    answers['market.discardPublishDraft'] = () => ({})
    const close = await openPage(oldEdits, plan, undefined, 'draft-1')
    close()
    let left = 0
    controls(flow!, () => left++)
    answers['market.published'] = () => refresh.promise
    await click('button', 'Discard draft')
    await act(async () => refresh.resolve({ ...activePublished, drafts: [] }))
    await settle()
    expect(left).toBe(1)
    expect(getPublishFlow(flow!)).toBeNull()
  })

  it.each(['', '   '])('removes a notes-only draft after clearing it to %j', async (notes) => {
    const close = await openPage()
    close()
    controls()
    await writeNotes('Temporary notes')
    await pause()
    expect(activeStore.getState().published?.drafts).toHaveLength(1)
    await writeNotes(notes)
    await pause()
    expect(activeStore.getState().published?.drafts).toEqual([])
  })

  it.each([{ fixes: [] }, { fixes: ['kept'] }])(
    'restores delayed fixes %j and the chosen version',
    async ({ fixes }) => {
      const pending = deferred<MarketPublished>()
      answers['market.people'] = (params) =>
        (params as { call: { do: string } }).call.do === 'issues'
          ? {
              result: {
                items: [
                  { id: 'kept', state: 'new' },
                  { id: 'default', state: 'seen' },
                ],
              },
            }
          : new Promise(() => {})
      answers['market.publishFolder'] = () => listing
      const close = await openPage(
        { ...oldEdits, fixes, version: '1.0.1' },
        { ...plan, picksVersion: true },
        pending.promise,
      )
      close()
      activePublished.mine!.listings = [
        { ...listing, versions: [{ version: '1.0.0', status: 'published' }] },
      ] as never
      controls()
      await act(async () => pending.resolve(activePublished))
      await settle()
      expect(screen.getByLabelText('Fixes').textContent).toBe(JSON.stringify(fixes))
      expect(screen.getByLabelText('Version').textContent).toBe('1.0.1')
      await click('button', 'Send version')
      expect(sent('market.publishFolder').at(-1)).toMatchObject({ fixes, version: '1.0.1' })
    },
  )

  it('allows a host draft refresh after the pending save rejects', async () => {
    const save = deferred<PublishDraft>()
    const refresh = deferred<MarketPublished>()
    answers['market.saveDraftEdits'] = () => save.promise
    const close = await openPage({ ...oldEdits, notes: 'Host notes' })
    close()
    controls()
    await writeNotes('Failed local notes')
    await pause()
    answers['market.published'] = () => refresh.promise
    const load = activeStore.getState().load()
    await act(async () => save.reject(new Error('disk full')))
    await act(async () =>
      refresh.resolve({
        ...activePublished,
        drafts: [
          {
            ...activePublished.drafts[0]!,
            edits: { ...oldEdits, notes: 'Refreshed host notes' },
          },
        ],
      }),
    )
    await load
    expect(activeStore.getState().published?.drafts[0]?.edits?.notes).toBe('Refreshed host notes')
    expect(activeStore.getState().draftEdits(FOLDER)).toBeUndefined()
  })

  it.each(['publish', 'discard'])(
    'does not resurrect a late save during %s refresh',
    async (operation) => {
      const save = deferred<PublishDraft>()
      answers['market.saveDraftEdits'] = () => save.promise
      answers['market.discardPublishDraft'] = () => ({})
      answers['market.publishFolder'] = () => listing
      const close = await openPage(oldEdits, plan, undefined, 'draft-1')
      close()
      controls()
      await writeNotes('Pending save')
      await pause()
      const payload = sent('market.saveDraftEdits').at(-1) as Pick<
        PublishDraft,
        'path' | 'manifest' | 'listingId' | 'edits'
      >
      expect(payload).toBeTruthy()
      const refresh = deferred<MarketPublished>()
      answers['market.published'] = () => refresh.promise
      await click('button', operation === 'publish' ? 'Send version' : 'Discard draft')
      await act(async () => save.resolve({ ...activePublished.drafts[0]!, ...payload }))
      expect(activeStore.getState().loading).toBe(true)
      await act(async () => refresh.resolve({ ...activePublished, drafts: [] }))
      await settle()
      expect(activeStore.getState().published?.drafts).toEqual([])
    },
  )

  it('Escape restores the original first-publish text and leaves no unsaved value', async () => {
    await openPage(undefined, firstPublish)
    await press(await typeIn('One-liner', 'Cancelled line'), 'Escape')
    expect(document.body.textContent).not.toContain('Cancelled line')
    await pause()
    expect(lastUnsaved()?.description).toBeUndefined()
  })

  it('keeps the second first-publish edit after closing and reopening a legacy draft', async () => {
    const close = await openPage(
      { ...oldEdits, unsaved: { description: 'Legacy line' } },
      firstPublish,
    )
    await press(await typeIn('One-liner', 'First edit'), 'Enter')
    await pause()
    await press(await typeIn('One-liner', 'Second edit'), 'Enter')
    await pause()
    const saved = (sent('market.saveDraftEdits').at(-1) as { edits: PublishDraftEdits }).edits
    expect(saved.unsaved).toBeUndefined()
    close()
    endPublishFlow(flow!)
    await openPage(saved, firstPublish)
    expect(document.body.textContent).toContain('Second edit')
    expect(document.body.textContent).not.toContain('Legacy line')
  })

  it('does not flush an empty writesLive draft when closing before the timer', async () => {
    answers['market.updateListing'] = () => listing
    const close = await openPage()
    await press(await typeIn('One-liner', 'Already on the listing'), 'Enter')
    close()
    expect(sent('market.saveDraftEdits')).toEqual([])
  })

  it('does not duplicate a completed autosave on unmount', async () => {
    const close = await openPage(undefined, firstPublish)
    await press(await typeIn('One-liner', 'Keep once'), 'Enter')
    await pause()
    const count = sent('market.saveDraftEdits').length
    close()
    expect(sent('market.saveDraftEdits')).toHaveLength(count)
  })
})
