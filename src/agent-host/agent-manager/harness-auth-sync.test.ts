// Batch 2 harness-specific auth/config sync tests:
// - Claude Code: gateway/key add & removal sync, credentialExpired lift on change, busy-session
//   account isolation (`runsOnOldAccount` + `readLimits({ fresh: true })`), awaiting `accountChanged`
//   before `readLimits`, and watch-target construction.
// - Antigravity: default & isolated `ownHome` external re-login healing from `required`, same-email
//   token renewal lifting `credentialExpired` while preserving unchanged expired files, and external
//   token deletion stopping stale idle runtimes.
// - Grok: cold-start `_x.ai/auth/info` deduplication, idle recycle on forced refresh for A->B /
//   logout / cache invalidation, and busy-session `cached_token` reload.
// - CodeBuddy: unchanged expired credentials stay expired, external credential rewrite heals and
//   recycles idle `codebuddy --acp`, and external logout stops idle processes cleanly.
// - Cursor: external switch and logout detected via `about --format json` recycle idle processes.
// - OpenCode: external connected-account changes lift `credentialExpired`, mark options dirty,
//   and recycle or defer-restart the runtime.

import { chmod, mkdir, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { PlanLimit } from '@shared/agent-host'
import type { Platform } from '@shared/platform'
import { DEFAULT_SETTINGS, type AddedAgent, type HostSettings } from '@shared/settings'
import { AgentManager } from '../agents'
import { ANTIGRAVITY } from '../agents/antigravity'
import { CLAUDE_CODE } from '../agents/claude-code'
import { CODEBUDDY } from '../agents/codebuddy'
import { CURSOR } from '../agents/cursor'
import { GROK } from '../agents/grok'
import { OPENCODE } from '../agents/opencode'
import {
  AGY_TOKEN_FILENAME,
  antigravityAuthWatchTargets,
  antigravityTokenFile,
  writeAgyTokenFile,
} from '../antigravity-token'
import type { AgentDefinition } from '../catalog'
import { codebuddyCredentialFile, codebuddyLogoutMarkerFile } from '../codebuddy/credentials'
import { type AgentConnection, type AgentInit, type ConnectionHooks } from '../connection'
import * as agyUsage from '../antigravity-usage'
import { Diagnostics } from '../diagnostics'
import type { AgentDriver, ProcessDriver } from '../driver'
import { TextRing } from '../ring'
import { EnvironmentService } from '../shell-env'
import { tempFolder } from '../testing/temp'
import { cursorAuthWatchTargets } from '../vendor-usage/cursor'
import { reconcileIdentity } from './antigravity-live'
import { claudeAuthWatchTargets } from './claude-auth-sync'
import { codebuddyAuthWatchTargets, openCodeConnectedAccountsKey } from './harness-auth-sync'
import { UsageLimits, type UsageLimitsHost } from './limits'
import type { Slot } from './slot'
import * as timings from './timings'

const BASE_CAPS: AgentInit['capabilities'] = {
  loadSession: true,
  listSessions: true,
  resumeSession: true,
  closeSession: true,
  deleteSession: false,
  forkSession: false,
  forkAtMessage: false,
  ownTitles: null,
  logout: false,
  steering: false,
  mcpHttp: false,
  mcpSse: false,
  mcpStdio: false,
  prompt: { image: false, audio: false, embeddedContext: false },
}

function makeSettings(
  agents: HostSettings['agents'],
  addedAgents: AddedAgent[] = [],
): HostSettings {
  return {
    locale: 'en',
    initialSetupDone: true,
    agents,
    addedAgents,
    disabledAgents: [],
    proxy: DEFAULT_SETTINGS.proxy,
    git: DEFAULT_SETTINGS.git,
    mcp: DEFAULT_SETTINGS.mcp,
    marketplace: DEFAULT_SETTINGS.marketplace,
    startModes: DEFAULT_SETTINGS.startModes,
    idleSessions: DEFAULT_SETTINGS.idleSessions,
    workflow: DEFAULT_SETTINGS.workflow,
    startedSessions: DEFAULT_SETTINGS.startedSessions,
    usage: { fromComputer: false },
    sessionTitles: true,
    promptSuggestions: true,
    continueAfterLimit: true,
    agentPasswords: false,
    lightModel: { mode: 'small' },
    defaultAgent: null,
    computerUse: DEFAULT_SETTINGS.computerUse,
    downloadService: false,
  }
}

async function createHostedClaudeHarness(options?: {
  initialEmail?: string
  initialLoggedIn?: boolean
  onReadLimits?: (readOpts?: { fresh?: boolean }) => Promise<PlanLimit[]>
}) {
  const root = await tempFolder('kettu-claude-sync-')
  const home = path.join(root, 'home')
  const cli = path.join(root, 'claude')
  const sdk = path.join(root, 'claude-sdk.mjs')
  const settingsFile = path.join(home, '.claude', 'settings.json')
  await mkdir(path.dirname(settingsFile), { recursive: true })
  await writeFile(cli, '#!/bin/sh\nexit 0\n')
  await chmod(cli, 0o755)
  await writeFile(sdk, 'export {}\n')

  const state = {
    loggedIn: options?.initialLoggedIn ?? true,
    email: options?.initialEmail ?? 'alice@example.com',
    subscriptionType: 'pro',
    liveSessions: 0,
    busySessions: 0,
  }
  const events: string[] = []
  const readLimitsCalls: Array<{ fresh?: boolean } | undefined> = []
  const platform: Platform = process.platform === 'win32' ? 'win32' : process.platform
  const nodeRuntime = { command: process.execPath, env: {} }

  const driver: AgentDriver = {
    kind: 'hosted',
    reads: { limits: true },
    connect: () =>
      ({
        closed: new Promise<void>(() => {}),
        isClosed: false,
        initialize: async () => ({
          name: 'Claude Code',
          version: '2.1.356',
          capabilities: BASE_CAPS,
          authMethods: [],
          raw: null,
        }),
        readLimits: async (readOpts?: { fresh?: boolean }) => {
          events.push(`readLimits:${readOpts?.fresh ? 'fresh' : 'default'}`)
          readLimitsCalls.push(readOpts)
          return options?.onReadLimits ? options.onReadLimits(readOpts) : []
        },
        close: () => {},
      }) as unknown as AgentConnection,
  }

  const agents = new AgentManager({
    catalog: [CLAUDE_CODE],
    platform,
    nodeRuntime,
    appVersion: '0.1.90',
    homeDir: home,
    env: new EnvironmentService({
      platform,
      nodeRuntime,
      baseEnv: { PATH: '/usr/bin', HOME: home, USERPROFILE: home },
      resolve: async ({ baseEnv }) => ({
        env: baseEnv,
        source: 'inherited',
        shell: null,
        durationMs: 0,
        warning: null,
      }),
      probe: async () => ({ nodeVersion: process.version, npmPath: null, nodePath: null }),
    }),
    diagnostics: new Diagnostics(),
    launcher: {
      launch: () => {
        throw new Error('hosted harness should not spawn via launcher')
      },
    },
    drivers: { 'claude-sdk': driver },
    settings: () => makeSettings({ 'claude-code': { enabled: true } }),
    reportsDir: path.join(root, 'reports'),
    adaptersDir: root,
    detect: async () => ({
      state: 'available',
      spec: {
        command: sdk,
        args: [],
        env: { CLAUDE_CODE_EXECUTABLE: cli },
        shell: false,
        display: { command: sdk, args: [], env: {} },
        cli,
      },
      adapter: null,
      cli: { path: cli, version: '2.1.356', variable: null, problem: null },
    }),
    runProgram: async () => ({
      code: state.loggedIn ? 0 : 1,
      signal: null,
      output: new TextRing(4096),
      stdout: JSON.stringify(
        state.loggedIn
          ? {
              loggedIn: true,
              authMethod: 'claude.ai',
              apiProvider: 'firstParty',
              email: state.email,
              subscriptionType: state.subscriptionType,
            }
          : { loggedIn: false, authMethod: 'none', apiProvider: 'firstParty' },
      ),
      timedOut: false,
      aborted: false,
    }),
    status: () => {},
    processes: () => {},
    authCommands: () => {},
  })

  agents.hooks = {
    liveSessions: () => state.liveSessions,
    busySessions: () => state.busySessions,
    agentExited: () => {},
    signedIn: () => {},
    accountChanged: async () => {
      events.push('accountChanged:start')
      await new Promise((resolve) => setTimeout(resolve, 15))
      events.push('accountChanged:end')
    },
    optionsKnown: () => true,
    optionsSeen: () => {},
    configChanged: () => {},
  }

  return { agents, state, events, readLimitsCalls, settingsFile, home }
}

async function createProcessHarness(options: {
  def: AgentDefinition
  version: string
  protocolKey?: 'acp' | 'acp-folders' | 'acp-providers'
  addedAgents?: AddedAgent[]
  liveSessions?: () => number
  runProgram?: NonNullable<ConstructorParameters<typeof AgentManager>[0]['runProgram']>
  fetch?: typeof globalThis.fetch
  createConnection: (hooks: ConnectionHooks, launchIndex: number) => AgentConnection
}) {
  const root = await tempFolder(`kettu-batch2-${options.def.id}-`)
  const platform: Platform = process.platform === 'win32' ? 'win32' : process.platform
  const nodeRuntime = { command: process.execPath, env: {} }
  const settings = makeSettings({ [options.def.id]: { enabled: true } }, options.addedAgents ?? [])
  const env = new EnvironmentService({
    platform,
    nodeRuntime,
    baseEnv: { PATH: '', HOME: root, USERPROFILE: root },
    resolve: async ({ baseEnv }) => ({
      env: baseEnv,
      source: 'inherited',
      shell: null,
      durationMs: 0,
      warning: null,
    }),
    probe: async () => ({ nodeVersion: null, npmPath: null, nodePath: null }),
  })

  let launches = 0
  let stops = 0
  const driver: ProcessDriver = {
    kind: 'process',
    connect: (_transport, ctx) => options.createConnection(ctx.hooks, launches),
  }

  const agents = new AgentManager({
    catalog: [options.def],
    platform,
    nodeRuntime,
    appVersion: '0.1.90',
    homeDir: root,
    env,
    diagnostics: new Diagnostics(),
    ...(options.runProgram ? { runProgram: options.runProgram } : {}),
    ...(options.fetch
      ? {
          network: {
            fetchFor: () => options.fetch!,
            routeFor: () => null,
          } as never,
        }
      : {}),
    detect: async () => ({
      state: 'available',
      spec: {
        command: `/usr/local/bin/${options.def.id}`,
        args: [],
        env: {},
        shell: false,
        display: { command: `/usr/local/bin/${options.def.id}`, args: [], env: {} },
      },
      adapter: null,
      cli: {
        path: `/usr/local/bin/${options.def.id}`,
        version: options.version,
        variable: null,
        problem: null,
      },
    }),
    launcher: {
      launch: () => {
        launches++
        let resolveExit!: () => void
        const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
          (resolve) => {
            resolveExit = () => resolve({ code: 0, signal: null })
          },
        )
        const run = {
          pid: 20000 + launches,
          startedAt: Date.now(),
          exited,
          hasExited: false,
          stop: async () => {
            if (!run.hasExited) {
              run.hasExited = true
              stops++
              resolveExit()
            }
            return { code: 0, signal: null }
          },
          kill: async () => {
            if (!run.hasExited) {
              run.hasExited = true
              stops++
              resolveExit()
            }
          },
          transport: { close: () => {} } as never,
        }
        return run
      },
    },
    drivers: {
      acp: driver,
      'acp-folders': driver,
      'acp-providers': driver,
      'opencode-server': driver,
      ...(options.protocolKey ? { [options.protocolKey]: driver } : {}),
    },
    settings: () => settings,
    reportsDir: path.join(root, 'reports'),
    adaptersDir: root,
    status: () => {},
    processes: () => {},
    authCommands: () => {},
  })

  const accountChangedEvents: string[] = []
  agents.hooks = {
    liveSessions: () => options.liveSessions?.() ?? 0,
    busySessions: () => options.liveSessions?.() ?? 0,
    agentExited: () => {},
    signedIn: () => {},
    accountChanged: async (id) => {
      accountChangedEvents.push(id)
    },
    optionsKnown: () => true,
    optionsSeen: () => {},
    configChanged: () => {},
  }

  await agents.list()
  return {
    agents,
    root,
    platform,
    launches: () => launches,
    stops: () => stops,
    accountChangedEvents,
  }
}

describe('Batch 2 harness auth and config sync', () => {
  const managers: AgentManager[] = []
  const track = (m: AgentManager) => {
    managers.push(m)
    return m
  }

  afterEach(async () => {
    while (managers.length > 0) {
      await managers.pop()!.stopAll()
    }
    vi.restoreAllMocks()
  })

  async function readyAntigravity(own = true) {
    const workDir = path.join(await tempFolder('kettu-agy-observer-'), 'work')
    const added = {
      id: 'antigravity~work' as const,
      name: 'Work',
      configDir: workDir,
      created: true,
    }
    const h = await createProcessHarness({
      def: ANTIGRAVITY,
      version: '1.5.32',
      runProgram: vi.fn().mockRejectedValue(new Error('unexpected usage probe')),
      addedAgents: own ? [added] : [],
      createConnection: () =>
        ({
          closed: new Promise<void>(() => {}),
          isClosed: false,
          initialize: async () => ({
            name: 'Antigravity',
            version: '1.5.32',
            capabilities: BASE_CAPS,
            authMethods: [],
            raw: {},
          }),
          close: () => {},
        }) as unknown as AgentConnection,
    })
    track(h.agents)
    const home = own ? workDir : h.root
    await writeAgyTokenFile(
      home,
      JSON.stringify({
        token: {
          access_token: 'fake-access',
          refresh_token: 'fake-refresh',
          expiry: '2099-01-01T00:00:00Z',
        },
        auth_method: 'oauth-personal',
        id_token_email: 'work@example.com',
      }),
    )
    await h.agents.list()
    const id = own ? added.id : 'antigravity'
    const slot = (h.agents as unknown as { slot(id: string): Slot }).slot(id)
    const limits = (h.agents as unknown as { usageLimits: UsageLimits }).usageLimits
    const sync = vi.spyOn(limits, 'syncAntigravityIdentity')
    const reads = vi.spyOn(limits, 'readSignInMethod')
    const runtime = await h.agents.ensureReady(id)
    await Promise.all(sync.mock.results.map((result) => result.value))
    await Promise.all(reads.mock.results.map((result) => result.value))
    expect(slot.starting).toBeNull()
    expect(slot.runtime).toBe(runtime)
    return { ...h, slot, limits, runtime, home, added, reads, sync }
  }

  it('contains Antigravity credential watcher identity I/O failures', async () => {
    const h = await readyAntigravity()
    const watcher = (
      h.agents as unknown as {
        configWatch: { onAntigravityAuthChanged(slot: Slot): Promise<void> }
      }
    ).configWatch
    const release = vi.spyOn(h.limits, 'releaseAfterAntigravitySwitch')
    const refresh = vi.spyOn(h.limits, 'refreshLimits')
    h.sync.mockRejectedValueOnce(new Error('controlled credential read failure'))

    await expect(watcher.onAntigravityAuthChanged(h.slot)).resolves.toBeUndefined()

    expect(release).not.toHaveBeenCalled()
    expect(refresh).not.toHaveBeenCalled()
    expect(h.slot.runtime).toBe(h.runtime)
    expect(h.stops()).toBe(0)
  })

  it.each(['stopped', 'has', 'isDisabled'] as const)(
    'rechecks Antigravity credential watcher liveness after identity I/O (%s)',
    async (guard) => {
      const h = await readyAntigravity()
      const watcher = (
        h.agents as unknown as {
          configWatch: {
            onAntigravityAuthChanged(slot: Slot): Promise<void>
            host: UsageLimitsHost
          }
        }
      ).configWatch
      const identity = Promise.withResolvers<{ method: null; accountSwitched: boolean }>()
      h.sync.mockReturnValueOnce(identity.promise)
      vi.spyOn(h.limits, 'releaseAfterAntigravitySwitch').mockResolvedValue()
      const hasLimits = vi.spyOn(h.limits, 'hasLimits')
      const refresh = vi.spyOn(h.limits, 'refreshLimits')
      const reading = watcher.onAntigravityAuthChanged(h.slot)
      vi.spyOn(watcher.host, guard).mockReturnValue(guard !== 'has')
      identity.resolve({ method: null, accountSwitched: true })
      await reading
      expect(hasLimits).not.toHaveBeenCalled()
      expect(refresh).not.toHaveBeenCalled()
      expect(h.slot.runtime).toBe(h.runtime)
      expect(h.stops()).toBe(0)
    },
  )

  it.each(['absent', 'settled'] as const)(
    'detaches Antigravity reconciliation from a new startup (captured: %s)',
    async (captured) => {
      const h = await readyAntigravity()
      const identity = Promise.withResolvers<{ method: null; accountSwitched: boolean }>()
      const previous = Promise.withResolvers<typeof h.runtime>()
      const startup = Promise.withResolvers<typeof h.runtime>()
      const release = vi.spyOn(h.limits, 'releaseAfterAntigravitySwitch').mockResolvedValue()
      h.sync.mockReturnValueOnce(identity.promise)
      h.slot.starting = captured === 'absent' ? null : previous.promise
      let finished = false
      const first = reconcileIdentity(h.limits, h.slot).then(() => {
        finished = true
      })
      previous.resolve(h.runtime)
      h.slot.starting = startup.promise
      h.sync.mockResolvedValueOnce({ method: null, accountSwitched: true })
      const second = reconcileIdentity(h.limits, h.slot)
      try {
        await second
        identity.resolve({ method: null, accountSwitched: true })
        await new Promise<void>((resolve) => setImmediate(resolve))
        expect(finished).toBe(true)
        expect(release).not.toHaveBeenCalled()
        expect(h.slot.starting).toBe(startup.promise)
        h.slot.starting = null
        startup.resolve(h.runtime)
        await first
        await h.limits.readSignInMethod(h.slot)
        expect(release).toHaveBeenCalledTimes(2)
        expect(release.mock.calls.map((call) => call[1])).toEqual([h.runtime, h.runtime])
      } finally {
        identity.resolve({ method: null, accountSwitched: false })
        h.slot.starting = null
        startup.resolve(h.runtime)
        await Promise.allSettled([first, second])
        await h.limits.readSignInMethod(h.slot)
      }
    },
  )

  it.each(['connected', 'opening', 'idle', 'stopping'] as const)(
    'preflights Antigravity scoped stopping across startup with a %s runtime',
    async (session) => {
      const h = await readyAntigravity()
      await h.agents.stop(h.slot.id)
      // The startup notification must not independently flush the restart flags under test.
      vi.spyOn(h.agents, 'sessionsChanged').mockImplementation(() => {})
      const entered = Promise.withResolvers<void>()
      const initialized = Promise.withResolvers<void>()
      const stopped = Promise.withResolvers<void>()
      const opening = Promise.withResolvers<void>()
      const watcher = (
        h.agents as unknown as {
          configWatch: {
            recordStartupInitOptions(slot: Slot, runtime: typeof h.runtime): Promise<void>
          }
        }
      ).configWatch
      vi.spyOn(watcher, 'recordStartupInitOptions').mockImplementationOnce(() => {
        entered.resolve()
        return initialized.promise
      })
      h.sync.mockResolvedValue({ method: 'oauth-personal', accountSwitched: false })
      const starting = h.agents.ensureReady(h.slot.id)
      await entered.promise
      const runtime = h.slot.runtime!
      expect(runtime).not.toBe(h.runtime)
      expect(h.slot.starting).not.toBeNull()
      const host = (h.limits as unknown as { host: UsageLimitsHost }).host
      const idle = setTimeout(() => {}, 60_000)
      const progress = setTimeout(() => {}, 60_000)
      const abort = new AbortController()
      Object.assign(h.slot, {
        idleTimer: idle,
        progressTimer: progress,
        proxyRestartPending: true,
        unhealthyRestartPending: true,
        launchAbort: abort,
      })
      const cleanup = host.stopProcess(h.slot, runtime)
      let finished = false
      void cleanup.then(() => {
        finished = true
      })
      try {
        await new Promise<void>((resolve) => setImmediate(resolve))
        expect(h.slot.idleTimer).toBe(idle)
        expect(h.slot.progressTimer).toBe(progress)
        expect(h.slot.proxyRestartPending).toBe(true)
        expect(h.slot.unhealthyRestartPending).toBe(true)
        expect(abort.signal.aborted).toBe(false)
        expect(finished).toBe(false)
        if (session === 'connected') h.agents.hooks.liveSessions = () => 1
        if (session === 'opening') h.slot.openings.add(opening.promise)
        if (session === 'stopping') h.slot.stopping = stopped.promise
        initialized.resolve()
        expect(await starting).toBe(runtime)
        await new Promise<void>((resolve) => setImmediate(resolve))
        if (session === 'stopping') {
          expect(finished).toBe(false)
          expect(h.stops()).toBe(1)
          expect(abort.signal.aborted).toBe(false)
          h.agents.hooks.liveSessions = () => 1
          h.slot.stopping = null
          stopped.resolve()
        }
        await cleanup
        const kept = session !== 'idle'
        expect(h.slot.runtime).toBe(kept ? runtime : null)
        expect(h.stops()).toBe(kept ? 1 : 2)
        expect(h.slot.idleTimer).toBe(kept ? idle : null)
        expect(h.slot.progressTimer).toBe(kept ? progress : null)
        expect(h.slot.proxyRestartPending).toBe(kept)
        expect(h.slot.unhealthyRestartPending).toBe(kept)
        expect(abort.signal.aborted).toBe(!kept)
      } finally {
        initialized.resolve()
        stopped.resolve()
        h.slot.stopping = null
        opening.resolve()
        h.slot.openings.delete(opening.promise)
        await Promise.allSettled([starting, cleanup])
        clearTimeout(idle)
        clearTimeout(progress)
        h.slot.idleTimer = h.slot.progressTimer = null
        h.slot.launchAbort = null
      }
    },
  )

  it.each(['startup', 'stop'] as const)(
    'skips Antigravity replacement options removal after waiting for an old %s',
    async (waiting) => {
      const h = await readyAntigravity()
      const host = (h.limits as unknown as { host: UsageLimitsHost }).host
      const stopped = Promise.withResolvers<void>()
      const startup = Promise.withResolvers<typeof h.runtime>()
      const removal = Promise.withResolvers<void>()
      const waited = vi.spyOn(timings, 'settledWithin').mockImplementation((promise) => promise)
      if (waiting === 'startup') h.slot.starting = startup.promise
      else h.slot.stopping = stopped.promise
      let finished = false
      const cleanup = host.stopProcess(h.slot, h.runtime).then(() => {
        finished = true
      })
      try {
        await h.slot.launched!.stop({ quitting: false })
        h.slot.starting = null
        h.slot.stopping = null
        const replacement = await h.agents.ensureReady(h.slot.id)
        h.slot.optionsRemoval = removal.promise
        stopped.resolve()
        startup.resolve(h.runtime)
        await new Promise<void>((resolve) => setImmediate(resolve))
        expect(finished).toBe(true)
        expect(waited).not.toHaveBeenCalled()
        expect(h.slot.runtime).toBe(replacement)
        expect(h.stops()).toBe(1)
      } finally {
        stopped.resolve()
        startup.resolve(h.runtime)
        removal.resolve()
        h.slot.starting = null
        h.slot.stopping = null
        h.slot.optionsRemoval = null
        await cleanup
      }
    },
  )

  it('keeps Antigravity scoped quit independent of an unfinished startup', async () => {
    const h = await readyAntigravity()
    const host = (h.limits as unknown as { host: UsageLimitsHost }).host
    const startup = Promise.withResolvers<typeof h.runtime>()
    h.slot.starting = startup.promise
    const manager = h.agents as unknown as { stopped: boolean }
    manager.stopped = true
    let finished = false
    const cleanup = host.stopProcess(h.slot, h.runtime).then(() => {
      finished = true
    })
    try {
      await new Promise<void>((resolve) => setImmediate(resolve))
      expect(finished).toBe(true)
      expect(h.stops()).toBe(1)
      expect(h.slot.runtime).toBeNull()
    } finally {
      h.slot.starting = null
      startup.resolve(h.runtime)
      await cleanup
    }
  })

  it.each([true, false])(
    'samples Antigravity plan refresh after identity I/O changes it to %s',
    async (needsRefresh) => {
      const h = await readyAntigravity()
      const entered = Promise.withResolvers<void>()
      const identity = Promise.withResolvers<{ method: string; accountSwitched: boolean }>()
      h.slot.agyPlanNeedsRefresh = !needsRefresh
      h.sync.mockImplementationOnce(() => {
        entered.resolve()
        return identity.promise
      })
      const release = vi.spyOn(h.limits, 'releaseAfterAntigravitySwitch')
      const reader = h.limits as unknown as { readAntigravityLimits(slot: Slot): Promise<void> }
      const reading = reader.readAntigravityLimits(h.slot)
      try {
        await entered.promise
        h.slot.agyPlanNeedsRefresh = needsRefresh
        identity.resolve({ method: 'api-key', accountSwitched: false })
        await reading
        expect(release).toHaveBeenCalledTimes(needsRefresh ? 1 : 0)
        expect(h.stops()).toBe(needsRefresh ? 1 : 0)
        expect(h.slot.runtime).toBe(needsRefresh ? null : h.runtime)
      } finally {
        identity.resolve({ method: 'api-key', accountSwitched: false })
        await reading
      }
    },
  )

  it.each(['runtime', 'null'] as const)(
    'serializes Antigravity releases without losing a list waiter (%s)',
    async (target) => {
      const h = await readyAntigravity(false)
      const entered = Promise.withResolvers<void>()
      const cleanup = Promise.withResolvers<void>()
      const changed = vi.spyOn(h.agents.hooks, 'accountChanged').mockImplementationOnce(() => {
        entered.resolve()
        return cleanup.promise
      })
      h.sync.mockResolvedValue({ method: 'oauth-personal', accountSwitched: false })
      const first = reconcileIdentity(h.limits, h.slot, () => true)
      await entered.promise
      if (target === 'null') h.slot.runtime = null
      const second = reconcileIdentity(h.limits, h.slot, () => true)
      let listed = false
      const listing = h.agents.list().then(() => (listed = true))
      try {
        await new Promise<void>((resolve) => setImmediate(resolve))
        expect(changed).toHaveBeenCalledTimes(1)
        expect(listed).toBe(false)
        cleanup.resolve()
        await Promise.all([first, second, listing])
        expect(changed).toHaveBeenCalledTimes(2)
        expect(h.stops()).toBe(target === 'runtime' ? 1 : 0)
      } finally {
        cleanup.resolve()
        await Promise.allSettled([first, second, listing])
        if (target === 'null') h.slot.runtime = h.runtime
      }
    },
  )

  it('contains Antigravity release rejection for a concurrent list reader', async () => {
    const h = await readyAntigravity(false)
    const entered = Promise.withResolvers<void>()
    const cleanup = Promise.withResolvers<void>()
    const host = (h.limits as unknown as { host: UsageLimitsHost }).host
    const log = vi.spyOn(host.deps.diagnostics, 'log')
    vi.spyOn(h.agents.hooks, 'accountChanged').mockImplementationOnce(() => {
      entered.resolve()
      return cleanup.promise
    })
    h.sync.mockResolvedValue({ method: null, accountSwitched: false })
    const first = reconcileIdentity(h.limits, h.slot, () => true)
    const observed = Promise.allSettled([first])
    await entered.promise
    const listing = h.agents.list()
    const listed = Promise.allSettled([listing])
    await new Promise<void>((resolve) => setImmediate(resolve))
    cleanup.reject(new Error('controlled release failure'))
    expect((await observed)[0].status).toBe('fulfilled')
    expect((await listed)[0].status).toBe('fulfilled')
    expect(log).toHaveBeenCalledWith('warn', `${h.slot.name}: controlled release failure`)
    expect(h.slot.runtime).toBe(h.runtime)
    expect(h.stops()).toBe(0)
    await h.agents.list()
  })

  it('serializes Antigravity scoped stops after concurrent options removal waits', async () => {
    const h = await readyAntigravity()
    const host = (h.limits as unknown as { host: UsageLimitsHost }).host
    const removal = Promise.withResolvers<void>()
    const stopping = Promise.withResolvers<void>()
    const stopped = Promise.withResolvers<void>()
    const stop = h.slot.launched!.stop.bind(h.slot.launched)
    const calls = vi.spyOn(h.slot.launched!, 'stop').mockImplementation(async (options) => {
      stopping.resolve()
      await stopped.promise
      return stop(options)
    })
    vi.spyOn(timings, 'settledWithin').mockImplementation((promise) => promise)
    h.slot.optionsRemoval = removal.promise
    const first = host.stopProcess(h.slot, h.runtime)
    const second = host.stopProcess(h.slot, h.runtime)
    try {
      removal.resolve()
      await stopping.promise
      await new Promise<void>((resolve) => setImmediate(resolve))
      expect(calls).toHaveBeenCalledTimes(1)
      stopped.resolve()
      await Promise.all([first, second])
      expect(h.stops()).toBe(1)
    } finally {
      removal.resolve()
      stopped.resolve()
      await Promise.allSettled([first, second])
      h.slot.optionsRemoval = null
    }
  })

  it.each(['connected', 'opening'] as const)(
    'preserves Antigravity runtime state when scoped stopping yields to a %s session',
    async (session) => {
      const h = await readyAntigravity()
      const host = (h.limits as unknown as { host: UsageLimitsHost }).host
      const removal = Promise.withResolvers<void>()
      const waiting = Promise.withResolvers<void>()
      vi.spyOn(timings, 'settledWithin').mockImplementationOnce((promise) => {
        waiting.resolve()
        return promise
      })
      const idle = setTimeout(() => {}, 60_000)
      const progress = setTimeout(() => {}, 60_000)
      const abort = new AbortController()
      Object.assign(h.slot, {
        idleTimer: idle,
        progressTimer: progress,
        proxyRestartPending: true,
        unhealthyRestartPending: true,
        launchAbort: abort,
        optionsRemoval: removal.promise,
      })
      const cleanup = host.stopProcess(h.slot, h.runtime)
      const opening = Promise.withResolvers<void>()
      try {
        await waiting.promise
        if (session === 'connected') h.agents.hooks.liveSessions = () => 1
        else h.slot.openings.add(opening.promise)
        removal.resolve()
        await cleanup
        expect(h.slot.runtime).toBe(h.runtime)
        expect(h.stops()).toBe(0)
        expect(h.slot.idleTimer).toBe(idle)
        expect(h.slot.progressTimer).toBe(progress)
        expect(h.slot.proxyRestartPending).toBe(true)
        expect(h.slot.unhealthyRestartPending).toBe(true)
        expect(abort.signal.aborted).toBe(false)
      } finally {
        removal.resolve()
        await cleanup
        opening.resolve()
        h.slot.openings.delete(opening.promise)
        clearTimeout(idle)
        clearTimeout(progress)
        h.slot.idleTimer = h.slot.progressTimer = null
        h.slot.optionsRemoval = null
        h.slot.launchAbort = null
      }
    },
  )

  it.each(['settings', 'account'] as const)(
    'contains Antigravity asynchronous cleanup errors from %s changes',
    async (observer) => {
      const h = await readyAntigravity()
      const host = (h.limits as unknown as { host: UsageLimitsHost }).host
      const log = vi.spyOn(host.deps.diagnostics, 'log')
      vi.spyOn(h.limits, 'releaseAfterAntigravitySwitch').mockRejectedValue(
        new Error('controlled asynchronous cleanup failure'),
      )
      h.sync.mockResolvedValue({ method: null, accountSwitched: true })
      const promises: Promise<unknown>[] = []
      const read = UsageLimits.prototype.readSignInMethod.bind(h.limits)
      h.reads.mockImplementation((slot) => {
        const promise = read(slot)
        promises.push(promise)
        void promise.catch(() => {})
        return promise
      })
      if (observer === 'settings') {
        const previous = makeSettings({ antigravity: { enabled: true } }, [h.added])
        await h.agents.settingsChanged(previous, {
          ...previous,
          addedAgents: [{ ...h.added, sharedConfig: true }],
        })
      } else {
        vi.spyOn(h.limits, 'refreshLimits').mockResolvedValue()
        const manager = h.agents as unknown as { setAccount: UsageLimitsHost['setAccount'] }
        manager.setAccount(h.slot, { kind: 'account', label: 'Updated', email: null })
      }
      expect(promises).toHaveLength(1)
      expect((await Promise.allSettled(promises)).map((result) => result.status)).toEqual([
        'fulfilled',
      ])
      expect(log).toHaveBeenCalledWith(
        'warn',
        `${h.slot.name}: controlled asynchronous cleanup failure`,
      )
    },
  )

  it.each(['connected', 'opening', 'replacement'] as const)(
    'coordinates Antigravity credential watcher cleanup with a %s runtime',
    async (session) => {
      const h = await readyAntigravity()
      const removal = Promise.withResolvers<void>()
      const waiting = Promise.withResolvers<void>()
      const watcher = (
        h.agents as unknown as {
          configWatch: { onAntigravityAuthChanged(slot: Slot): Promise<void> }
        }
      ).configWatch
      vi.spyOn(timings, 'settledWithin').mockImplementationOnce((promise) => {
        waiting.resolve()
        return promise
      })
      h.sync.mockResolvedValueOnce({ method: null, accountSwitched: true })
      vi.spyOn(h.limits, 'refreshLimits').mockResolvedValue()
      h.slot.optionsRemoval = removal.promise
      const cleanup = watcher.onAntigravityAuthChanged(h.slot)
      let expected = h.runtime
      const opening = Promise.withResolvers<void>()
      try {
        await waiting.promise
        if (session === 'connected') h.agents.hooks.liveSessions = () => 1
        else if (session === 'opening') h.slot.openings.add(opening.promise)
        else {
          await h.slot.launched!.stop({ quitting: false })
          expected = await h.agents.ensureReady(h.slot.id)
          expect(expected).not.toBe(h.runtime)
        }
        removal.resolve()
        await cleanup
        await Promise.all(h.reads.mock.results.map((result) => result.value))
        expect(h.slot.runtime).toBe(expected)
        expect(h.stops()).toBe(session === 'replacement' ? 1 : 0)
        expect(h.limits.refreshLimits).toHaveBeenCalledWith(h.slot.id, {
          force: false,
          skipCooldown: true,
        })
      } finally {
        removal.resolve()
        opening.resolve()
        h.slot.openings.delete(opening.promise)
        await cleanup
        h.slot.optionsRemoval = null
      }
    },
  )

  it.each(['detect', 'config', 'account', 'hidden'] as const)(
    'releases Antigravity when %s observes deletion first',
    async (observer) => {
      const h = await readyAntigravity()
      const release = vi.spyOn(h.limits, 'releaseAfterAntigravitySwitch')
      h.reads.mockClear()
      await rm(antigravityTokenFile(h.home, h.platform), { force: true })
      if (observer === 'detect') await h.agents.check(h.slot.id)
      if (observer === 'config') {
        const previous = makeSettings({ antigravity: { enabled: true } }, [h.added])
        await h.agents.settingsChanged(previous, {
          ...previous,
          addedAgents: [{ ...h.added, sharedConfig: true }],
        })
      }
      if (observer === 'account') {
        vi.spyOn(h.limits, 'refreshLimits').mockResolvedValue()
        const manager = h.agents as unknown as { setAccount: UsageLimitsHost['setAccount'] }
        manager.setAccount(h.slot, { kind: 'account', label: 'Updated', email: null })
      }
      if (observer === 'hidden') {
        Object.assign(h.runtime.connection, {
          newSession: async () => {
            h.slot.agyStateEpoch++
            return { sessionId: 'hidden-options', config: [] }
          },
          removeHidden: async () => {},
        })
        const manager = h.agents as unknown as {
          readInHiddenSession: UsageLimitsHost['readInHiddenSession']
        }
        await manager.readInHiddenSession(h.slot, h.runtime, () => {}, undefined)
      }
      await Promise.all(h.reads.mock.results.map((result) => result.value))
      expect(h.reads).toHaveBeenCalledWith(h.slot)
      expect(h.stops()).toBe(1)
      expect(h.slot.runtime).toBeNull()
      expect(h.slot.signIn).toBe('required')
      expect(release).toHaveBeenCalledTimes(1)
      await h.agents.list()
      await h.agents.refreshLimits(h.slot.id)
      expect(h.stops()).toBe(1)
      expect(h.launches()).toBe(1)
      expect(release).toHaveBeenCalledTimes(1)
    },
  )

  it('releases Antigravity in the deferred shared-home observer', async () => {
    const h = await readyAntigravity(false)
    h.agents.hooks.busySessions = () => 1
    h.slot.agyUsesFileStorage = false
    h.slot.limitsReadAt = 0
    h.slot.limitsDeferredAfterAcpUntil = Date.now() + 60_000
    expect(h.limits.antigravityHome(h.slot).ownHome).toBeNull()
    expect(h.limits.shouldDeferAntigravityUsage(h.slot)).toBe(true)
    h.sync.mockImplementationOnce(async () => {
      h.slot.signIn = 'required'
      return { method: null, accountSwitched: true }
    })
    const release = vi.spyOn(h.limits, 'releaseAfterAntigravitySwitch')
    await h.agents.refreshLimits(h.slot.id)
    expect(release).toHaveBeenCalledTimes(1)
    expect(h.stops()).toBe(1)
    expect(h.slot.runtime).toBeNull()
    expect(h.slot.limitsDeferred).toBe(false)
    expect(h.launches()).toBe(1)
  })

  it('releases the observed idle Antigravity runtime after startup settles', async () => {
    const h = await readyAntigravity()
    await h.agents.stop(h.slot.id)
    const changed = Promise.withResolvers<{ method: string; accountSwitched: boolean }>()
    h.sync.mockReturnValueOnce(changed.promise)
    const release = vi.spyOn(h.limits, 'releaseAfterAntigravitySwitch')
    h.reads.mockClear()
    const runtime = await h.agents.ensureReady(h.slot.id)
    expect(h.slot.starting).toBeNull()
    expect(h.slot.runtime).toBe(runtime)
    changed.resolve({ method: 'oauth-personal', accountSwitched: true })
    await vi.waitFor(() => expect(release).toHaveBeenCalledTimes(1))
    await Promise.all(release.mock.results.map((result) => result.value))
    expect(h.stops()).toBe(2)
    expect(h.slot.runtime).toBeNull()
    expect(h.launches()).toBe(2)
  })

  it.each(['same-start', 'replacement', 'pending'] as const)(
    'releases Antigravity when list overlaps initialization (%s)',
    async (outcome) => {
      const initializing = Promise.withResolvers<void>()
      const initialized = Promise.withResolvers<void>()
      const h = await createProcessHarness({
        def: ANTIGRAVITY,
        version: '1.5.32',
        runProgram: vi.fn().mockRejectedValue(new Error('unexpected usage probe')),
        createConnection: () =>
          ({
            closed: new Promise<void>(() => {}),
            isClosed: false,
            initialize: async () => {
              initializing.resolve()
              await initialized.promise
              return {
                name: 'Antigravity',
                version: '1.5.32',
                capabilities: BASE_CAPS,
                authMethods: [],
                raw: {},
              }
            },
            close: () => {},
          }) as unknown as AgentConnection,
      })
      track(h.agents)
      await h.agents.list()
      const slot = (h.agents as unknown as { slot(id: string): Slot }).slot('antigravity')
      const limits = (h.agents as unknown as { usageLimits: UsageLimits }).usageLimits
      const sync = vi.spyOn(limits, 'syncAntigravityIdentity').mockResolvedValue({
        method: null,
        accountSwitched: false,
      })
      const release = vi.spyOn(limits, 'releaseAfterAntigravitySwitch')
      const start = h.agents.ensureReady(slot.id)
      await initializing.promise
      const identityRead = Promise.withResolvers<void>()
      const changed = Promise.withResolvers<{ method: null; accountSwitched: boolean }>()
      sync.mockImplementationOnce(() => {
        identityRead.resolve()
        return changed.promise
      })
      const listing = h.agents.list()
      try {
        await identityRead.promise
        expect(slot.runtime).toBeNull()
        expect(slot.starting).not.toBeNull()
        if (outcome === 'pending') {
          changed.resolve({ method: null, accountSwitched: true })
          await listing
          expect(release).not.toHaveBeenCalled()
          expect(h.stops()).toBe(0)
        }
        initialized.resolve()
        const started = await start
        if (outcome !== 'pending') expect(slot.runtime).toBe(started)
        expect(slot.starting).toBeNull()
        let replacement: typeof started | null = null
        if (outcome === 'replacement') {
          await slot.launched!.stop({ quitting: false })
          replacement = await h.agents.ensureReady(slot.id)
          expect(replacement).not.toBe(started)
          expect(slot.runtime).toBe(replacement)
        }
        changed.resolve({ method: null, accountSwitched: true })
        await listing
        if (outcome === 'pending') {
          await vi.waitFor(() => expect(release).toHaveBeenCalledTimes(1))
          await Promise.all(release.mock.results.map((result) => result.value))
        }
        expect(slot.runtime).toBe(replacement)
        expect(h.stops()).toBe(1)
        expect(h.launches()).toBe(outcome === 'replacement' ? 2 : 1)
        expect(release).toHaveBeenCalledTimes(1)
        await h.agents.list()
        expect(slot.runtime).toBe(replacement)
        expect(h.stops()).toBe(1)
      } finally {
        initialized.resolve()
        changed.resolve({ method: null, accountSwitched: false })
        await Promise.all([start, listing])
      }
    },
  )

  it('releases Antigravity after a pending startup without waiting on itself', async () => {
    const h = await readyAntigravity()
    const startup = Promise.withResolvers<typeof h.runtime>()
    const release = vi.spyOn(h.limits, 'releaseAfterAntigravitySwitch')
    h.slot.starting = startup.promise
    try {
      await rm(antigravityTokenFile(h.home, h.platform), { force: true })
      await h.limits.readSignInMethod(h.slot)
      expect(release).not.toHaveBeenCalled()
      expect(h.stops()).toBe(0)
      h.slot.starting = null
      startup.resolve(h.runtime)
      await vi.waitFor(() => expect(release).toHaveBeenCalledTimes(1))
      await Promise.all(release.mock.results.map((result) => result.value))
      expect(h.slot.runtime).toBeNull()
      expect(h.stops()).toBe(1)
    } finally {
      h.slot.starting = null
      startup.resolve(h.runtime)
    }
  })

  it.each([
    { scoped: true, session: 'connected' },
    { scoped: true, session: 'opening' },
    { scoped: true, session: 'idle' },
    { scoped: false, session: 'connected' },
    { scoped: false, session: 'opening' },
  ] as const)(
    'keeps Antigravity sessions acquired during options removal ($scoped, $session)',
    async ({ scoped, session }) => {
      const h = await readyAntigravity()
      let connected = 0
      h.agents.hooks.liveSessions = () => connected
      const removal = Promise.withResolvers<void>()
      const waiting = Promise.withResolvers<void>()
      const opened = Promise.withResolvers<void>()
      const acquired = Promise.withResolvers<typeof h.runtime>()
      const waited = vi.spyOn(timings, 'settledWithin').mockImplementationOnce((promise) => {
        waiting.resolve()
        return promise
      })
      h.slot.optionsRemoval = removal.promise
      h.sync.mockResolvedValue({ method: 'oauth-personal', accountSwitched: false })
      const cleanup = h.limits.releaseAfterAntigravitySwitch(h.slot, scoped ? h.runtime : undefined)
      let opening: Promise<void> | undefined
      try {
        await waiting.promise
        expect(waited).toHaveBeenCalledWith(removal.promise, timings.REMOVAL_WAIT_MS)
        if (session !== 'idle') {
          opening = h.agents.whileOpening(
            h.slot.id,
            (async () => {
              const runtime = await h.agents.ensureReady(h.slot.id)
              acquired.resolve(runtime)
              await opened.promise
              connected++
            })(),
          )
          expect(await acquired.promise).toBe(h.runtime)
          if (session === 'connected') {
            opened.resolve()
            await opening
          } else {
            expect(connected).toBe(0)
            expect(h.slot.openings.size).toBe(1)
          }
        }
        removal.resolve()
        await cleanup
        const kept = scoped && session !== 'idle'
        expect(h.stops()).toBe(kept ? 0 : 1)
        expect(h.slot.runtime).toBe(kept ? h.runtime : null)
        expect(h.launches()).toBe(1)
      } finally {
        removal.resolve()
        opened.resolve()
        await opening
        await cleanup
        h.slot.optionsRemoval = null
      }
    },
  )

  it('keeps Antigravity replacement startup state during stale scoped stop', async () => {
    const h = await readyAntigravity()
    await h.agents.stop(h.slot.id)
    const replacement = await h.agents.ensureReady(h.slot.id)
    const abort = new AbortController()
    const idle = setTimeout(() => {}, 60_000)
    const progress = setTimeout(() => {}, 60_000)
    h.slot.launchAbort = abort
    h.slot.idleTimer = idle
    h.slot.progressTimer = progress
    const host = (h.limits as unknown as { host: UsageLimitsHost }).host
    try {
      await host.stopProcess(h.slot, h.runtime)
      expect(abort.signal.aborted).toBe(false)
      expect(h.slot.idleTimer).toBe(idle)
      expect(h.slot.progressTimer).toBe(progress)
      expect(h.slot.runtime).toBe(replacement)
      expect(h.stops()).toBe(1)
    } finally {
      clearTimeout(idle)
      clearTimeout(progress)
      h.slot.idleTimer = h.slot.progressTimer = null
      h.slot.launchAbort = null
    }
  })

  it.each(['no-start', 'rejected-start'] as const)(
    'keeps Antigravity replacements after null-runtime cleanup (%s)',
    async (outcome) => {
      const initialized = Promise.withResolvers<void>()
      const initializing = Promise.withResolvers<void>()
      const h = await createProcessHarness({
        def: ANTIGRAVITY,
        version: '1.5.32',
        runProgram: vi.fn().mockRejectedValue(new Error('unexpected usage probe')),
        createConnection: (_hooks, index) =>
          ({
            closed: new Promise<void>(() => {}),
            isClosed: false,
            initialize: async () => {
              if (outcome === 'rejected-start' && index === 1) {
                initializing.resolve()
                await initialized.promise
              }
              return {
                name: 'Antigravity',
                version: '1.5.32',
                capabilities: BASE_CAPS,
                authMethods: [],
                raw: {},
              }
            },
            close: () => {},
          }) as unknown as AgentConnection,
      })
      track(h.agents)
      const slot = (h.agents as unknown as { slot(id: string): Slot }).slot('antigravity')
      const limits = (h.agents as unknown as { usageLimits: UsageLimits }).usageLimits
      const sync = vi.spyOn(limits, 'syncAntigravityIdentity').mockResolvedValue({
        method: null,
        accountSwitched: false,
      })
      const entered = Promise.withResolvers<void>()
      const changed = Promise.withResolvers<void>()
      const hook = vi.spyOn(h.agents.hooks, 'accountChanged').mockImplementationOnce(() => {
        entered.resolve()
        return changed.promise
      })
      const release = vi.spyOn(limits, 'releaseAfterAntigravitySwitch')
      let start: Promise<unknown> | undefined
      if (outcome === 'rejected-start') {
        start = h.agents.ensureReady(slot.id).catch((error: unknown) => error)
        await initializing.promise
      }
      const identity = Promise.withResolvers<{ method: null; accountSwitched: boolean }>()
      sync.mockReturnValueOnce(identity.promise)
      const reading = limits.readSignInMethod(slot)
      try {
        if (outcome === 'rejected-start') {
          initialized.reject(new Error('controlled initialization failure'))
          expect(await start).toBeInstanceOf(Error)
          expect(slot.starting).toBeNull()
          await h.agents.retry(slot.id)
        }
        identity.resolve({ method: null, accountSwitched: true })
        await entered.promise
        expect(slot.runtime).toBeNull()
        const stops = h.stops()
        const replacement = await h.agents.ensureReady(slot.id)
        changed.resolve()
        await reading
        await Promise.all(release.mock.results.map((result) => result.value))
        expect(slot.runtime).toBe(replacement)
        expect(h.stops()).toBe(stops)
        expect(hook).toHaveBeenCalledTimes(1)
      } finally {
        identity.resolve({ method: null, accountSwitched: false })
        initialized.resolve()
        changed.resolve()
        await start
        await reading
      }
    },
  )

  it.each(['stale', 'fresh'] as const)(
    'cancels Antigravity usage at identity detection (%s)',
    async (read) => {
      const h = await readyAntigravity()
      const startup = Promise.withResolvers<typeof h.runtime>()
      const oldRead = { abort: new AbortController(), done: Promise.resolve() }
      const freshRead = { abort: new AbortController(), done: Promise.resolve() }
      h.slot.starting = startup.promise
      h.slot.agyUsageRead = oldRead
      h.sync.mockResolvedValueOnce({ method: 'oauth-personal', accountSwitched: true })
      const release = vi.spyOn(h.limits, 'releaseAfterAntigravitySwitch')
      try {
        await h.limits.readSignInMethod(h.slot)
        if (read === 'stale') expect(oldRead.abort.signal.aborted).toBe(true)
        h.slot.agyUsageRead = freshRead
        h.slot.starting = null
        startup.resolve(h.runtime)
        await vi.waitFor(() => expect(release).toHaveBeenCalledTimes(1))
        await Promise.all(release.mock.results.map((result) => result.value))
        expect(freshRead.abort.signal.aborted).toBe(false)
      } finally {
        h.slot.starting = null
        h.slot.agyUsageRead = null
        startup.resolve(h.runtime)
      }
    },
  )

  it('settles Antigravity account cleanup after a runtime replacement during identity I/O', async () => {
    const h = await readyAntigravity()
    const identity = Promise.withResolvers<{ method: null; accountSwitched: boolean }>()
    const entered = Promise.withResolvers<void>()
    const cleanup = Promise.withResolvers<void>()
    const oldRead = { abort: new AbortController(), done: Promise.resolve() }
    h.slot.agyUsageRead = oldRead
    h.sync.mockReturnValueOnce(identity.promise)
    let settled = false
    const reading = h.limits.readSignInMethod(h.slot).then(() => (settled = true))
    await h.agents.stop(h.slot.id)
    const replacement = await h.agents.ensureReady(h.slot.id)
    const hook = vi.spyOn(h.agents.hooks, 'accountChanged').mockImplementationOnce(() => {
      entered.resolve()
      return cleanup.promise
    })
    try {
      identity.resolve({ method: null, accountSwitched: true })
      await new Promise<void>((resolve) => setImmediate(resolve))
      expect(oldRead.abort.signal.aborted).toBe(true)
      expect(hook).toHaveBeenCalledTimes(1)
      await entered.promise
      expect(settled).toBe(false)
      cleanup.resolve()
      await reading
      expect(h.slot.runtime).toBe(replacement)
      expect(h.stops()).toBe(1)
    } finally {
      identity.resolve({ method: null, accountSwitched: false })
      cleanup.resolve()
      h.slot.agyUsageRead = null
      await reading
    }
  })

  it('settles Antigravity list after an earlier observer completes cleanup', async () => {
    const h = await readyAntigravity(false)
    const entered = Promise.withResolvers<void>()
    const cleanup = Promise.withResolvers<void>()
    const secondRead = Promise.withResolvers<void>()
    vi.spyOn(h.agents.hooks, 'accountChanged').mockImplementationOnce(() => {
      entered.resolve()
      return cleanup.promise
    })
    h.sync
      .mockResolvedValueOnce({ method: null, accountSwitched: true })
      .mockImplementationOnce(async () => {
        secondRead.resolve()
        return { method: null, accountSwitched: false }
      })
    const observer = h.limits.readSignInMethod(h.slot)
    await entered.promise
    let listed = false
    const listing = h.agents.list().then(() => (listed = true))
    try {
      await secondRead.promise
      await new Promise<void>((resolve) => setImmediate(resolve))
      expect(listed).toBe(false)
      expect(h.slot.runtime).toBe(h.runtime)
      cleanup.resolve()
      await Promise.all([observer, listing])
      expect(h.slot.runtime).toBeNull()
      expect(h.stops()).toBe(1)
    } finally {
      cleanup.resolve()
      await Promise.all([observer, listing])
    }
  })

  it.each(['before-usage', 'after-usage', 'shared-check', 'plan-refresh'] as const)(
    'settles Antigravity initialization after the %s observer',
    async (observer) => {
      const h = await readyAntigravity(observer !== 'shared-check')
      const startup = Promise.withResolvers<typeof h.runtime>()
      h.slot.runtime = null
      h.slot.starting = startup.promise
      h.sync.mockResolvedValue({ method: 'oauth-personal', accountSwitched: false })
      vi.spyOn(h.limits, 'refreshLimits').mockResolvedValue()
      vi.spyOn(h.limits, 'probeAntigravityPlan').mockResolvedValue(false)
      vi.spyOn(agyUsage, 'readAntigravityUsage').mockResolvedValue({ limits: [], balances: [] })
      const release = vi.spyOn(h.limits, 'releaseAfterAntigravitySwitch')
      if (observer === 'after-usage') {
        h.sync
          .mockResolvedValueOnce({ method: 'oauth-personal', accountSwitched: false })
          .mockImplementationOnce(async () => {
            h.slot.accountEpoch++
            return { method: 'oauth-personal', accountSwitched: true }
          })
      } else {
        h.sync.mockResolvedValueOnce({
          method: null,
          accountSwitched: observer !== 'plan-refresh',
        })
        h.slot.agyPlanNeedsRefresh = observer === 'plan-refresh'
      }
      try {
        if (observer === 'shared-check') await h.limits.checkSharedAccount(h.slot.id)
        else {
          const limits = h.limits as unknown as {
            readAntigravityLimits(slot: Slot): Promise<void>
          }
          await limits.readAntigravityLimits(h.slot)
        }
        expect(h.stops()).toBe(0)
        h.slot.runtime = h.runtime
        h.slot.starting = null
        startup.resolve(h.runtime)
        await vi.waitFor(() => expect(release).toHaveBeenCalledTimes(1))
        await Promise.all(release.mock.results.map((result) => result.value))
        expect(h.stops()).toBe(1)
        expect(h.slot.runtime).toBeNull()
        if (observer === 'after-usage') expect(h.slot.agyOptionsAllowShrink).toBe(true)
      } finally {
        h.slot.starting = null
        startup.resolve(h.runtime)
      }
    },
  )

  it.each(['required', 'cooldown', 'deferred'] as const)(
    'releases Antigravity then stops disabled limits work (%s)',
    async (observer) => {
      const h = await readyAntigravity(observer !== 'deferred')
      const host = (h.limits as unknown as { host: UsageLimitsHost }).host
      const disabled = vi.spyOn(host, 'isDisabled').mockReturnValue(false)
      const openings = vi.spyOn(host, 'afterOpenings').mockResolvedValue()
      h.slot.signIn = observer === 'required' ? 'required' : 'signed-in'
      h.slot.limitsReadAt = observer === 'cooldown' ? Date.now() : 0
      if (observer === 'deferred') {
        h.agents.hooks.busySessions = () => 1
        h.slot.agyUsesFileStorage = false
        h.slot.limitsDeferredAfterAcpUntil = Date.now() + 60_000
        expect(h.limits.shouldDeferAntigravityUsage(h.slot)).toBe(true)
      }
      h.sync.mockImplementationOnce(async () => {
        h.slot.signIn = 'signed-in'
        return { method: 'oauth-personal', accountSwitched: true }
      })
      const release = vi
        .spyOn(h.limits, 'releaseAfterAntigravitySwitch')
        .mockImplementation(async () => {
          h.slot.limitsReadAt = 0
          disabled.mockReturnValue(true)
        })
      await h.agents.refreshLimits(h.slot.id)
      expect(release).toHaveBeenCalledTimes(1)
      expect(openings).not.toHaveBeenCalled()
      expect(h.slot.limitsDeferred).toBe(false)
    },
  )

  it('syncs Claude Code gateway add/remove via list(), terminalConfigChanged, and non-forced refreshLimits, lifting credentialExpired on change', async () => {
    const h = await createHostedClaudeHarness()
    track(h.agents)
    await h.agents.list()
    await h.agents.refreshAccount('claude-code', { force: true })
    expect(h.agents.status('claude-code').account).toMatchObject({
      kind: 'account',
      email: 'alice@example.com',
    })

    // Mark expired, then externally configure a custom gateway in settings.json:
    // list() alone must switch to gateway and lift credentialExpired.
    h.agents.authRequired('claude-code', { credentialExpired: true })
    expect(h.agents.status('claude-code').credentialExpired).toBe(true)

    await writeFile(
      h.settingsFile,
      JSON.stringify({
        env: {
          ANTHROPIC_BASE_URL: 'https://gateway.example.test',
          ANTHROPIC_AUTH_TOKEN: 'tok-gw-1',
        },
      }),
      'utf8',
    )
    await h.agents.list()
    expect(h.agents.status('claude-code').account?.kind).toBe('gateway')
    expect(h.agents.status('claude-code').signIn).toBe('signed-in')
    expect(h.agents.status('claude-code').credentialExpired).toBeUndefined()

    // Removing the gateway from settings.json clears the stale gateway on list() / non-forced
    // refreshLimits() and recovers the underlying official subscription via auth status.
    await writeFile(h.settingsFile, JSON.stringify({ env: {} }), 'utf8')
    await h.agents.refreshLimits('claude-code', { force: false })
    expect(h.agents.status('claude-code').account).toMatchObject({
      kind: 'account',
      email: 'alice@example.com',
    })
    expect(h.agents.status('claude-code').signIn).toBe('signed-in')
  })

  it('awaits accountChanged before Claude readLimits and isolates busy old-account sessions with { fresh: true }', async () => {
    const now = Date.now()
    const freshLimit: PlanLimit = {
      window: 'five_hour',
      label: '5-hour',
      usedPercent: 12,
      resetsAt: now + 3_600_000,
      state: 'ok',
      observedAt: now,
    }
    const h = await createHostedClaudeHarness({
      initialEmail: 'alice@example.com',
      onReadLimits: async () => [freshLimit],
    })
    track(h.agents)
    await h.agents.list()
    await h.agents.refreshAccount('claude-code', { force: true })

    // 1. Idle session switch: accountChanged must finish BEFORE readLimits starts.
    h.events.length = 0
    h.state.email = 'bob@example.com'
    await h.agents.refreshAccount('claude-code', { force: true })
    const endIdx = h.events.indexOf('accountChanged:end')
    const readIdx = h.events.findIndex((e) => e.startsWith('readLimits:'))
    expect(endIdx).toBeGreaterThan(-1)
    expect(readIdx).toBeGreaterThan(endIdx)
    expect(h.readLimitsCalls.at(-1)).toBeUndefined()

    // 2. Busy session during account switch: runsOnOldAccount blocks stale rate_limit_event and
    // forces connection.readLimits({ fresh: true }) so the busy old session is never queried.
    h.state.liveSessions = 1
    h.state.busySessions = 1
    h.state.email = 'carol@example.com'
    await h.agents.refreshAccount('claude-code', { force: true })
    expect(h.readLimitsCalls.at(-1)).toEqual({ fresh: true })

    // Stale rate_limit_event from the busy Bob turn must be ignored while busy > 0.
    h.agents.setLimit('claude-code', {
      window: 'five_hour',
      label: '5-hour',
      usedPercent: 99,
      resetsAt: now + 3_600_000,
      state: 'reached',
      observedAt: now + 500,
    })
    expect(h.agents.status('claude-code').limits[0]?.usedPercent).toBe(12)

    // Once the busy turn finishes, sessionsChanged advances runEpoch and new limits apply again.
    h.state.liveSessions = 0
    h.state.busySessions = 0
    h.agents.sessionsChanged('claude-code')
    h.agents.setLimit('claude-code', {
      window: 'five_hour',
      label: '5-hour',
      usedPercent: 34,
      resetsAt: now + 3_600_000,
      state: 'ok',
      observedAt: now + 1000,
    })
    expect(h.agents.status('claude-code').limits[0]?.usedPercent).toBe(34)
  })

  it.each([
    { active: 0, observer: 'limits' },
    { active: 1, observer: 'limits' },
    { active: 0, observer: 'list' },
    { active: 1, observer: 'list' },
  ])('heals isolated Antigravity ($observer, $active)', async ({ active, observer }) => {
    let liveCount = 0
    const workDir = path.join(await tempFolder('kettu-agy-own-'), 'work')
    const h = await createProcessHarness({
      def: ANTIGRAVITY,
      version: '1.5.32',
      liveSessions: () => liveCount,
      runProgram: vi.fn().mockRejectedValue(new Error('unexpected usage probe')),
      addedAgents: [
        {
          id: 'antigravity~work',
          name: 'Work',
          configDir: workDir,
          created: true,
        },
      ],
      createConnection: () =>
        ({
          closed: new Promise<void>(() => {}),
          isClosed: false,
          initialize: async () => ({
            name: 'Antigravity',
            version: '1.5.32',
            capabilities: BASE_CAPS,
            authMethods: [],
            raw: {},
          }),
          authenticate: async () => {},
          logout: async () => {},
          close: () => {},
        }) as unknown as AgentConnection,
    })
    track(h.agents)

    await writeAgyTokenFile(
      workDir,
      JSON.stringify({
        token: {
          access_token: 'ya29.token-v1',
          refresh_token: '1//refresh-v1',
          expiry: '2099-01-01T00:00:00Z',
        },
        auth_method: 'oauth-personal',
        id_token_email: 'work@example.com',
      }),
    )

    await h.agents.list()
    await h.agents.ensureReady('antigravity~work')
    expect(h.agents.status('antigravity~work').signIn).toBe('signed-in')
    expect(h.agents.status('antigravity~work').account?.email).toBe('work@example.com')

    // Mark expired while the SAME token file remains on disk -> list() must keep required + expired.
    h.agents.authRequired('antigravity~work', { credentialExpired: true })
    await h.agents.list()
    expect(h.agents.status('antigravity~work').signIn).toBe('required')
    expect(h.agents.status('antigravity~work').credentialExpired).toBe(true)
    expect(h.stops()).toBe(0)

    // External re-login rewrites the token file for the SAME email -> list() heals signed-in,
    // clears credentialExpired, and stops the stale idle agy process.
    await writeAgyTokenFile(
      workDir,
      JSON.stringify({
        token: {
          access_token: 'ya29.token-v2-fresh',
          refresh_token: '1//refresh-v2',
          expiry: '2099-01-01T00:00:00Z',
        },
        auth_method: 'oauth-personal',
        id_token_email: 'work@example.com',
      }),
    )
    await h.agents.list()
    expect(h.agents.status('antigravity~work').signIn).toBe('signed-in')
    expect(h.agents.status('antigravity~work').credentialExpired).toBeUndefined()
    expect(h.stops()).toBe(1)

    const slot = (h.agents as unknown as { slot(id: string): Slot }).slot('antigravity~work')
    const limits = (h.agents as unknown as { usageLimits: UsageLimits }).usageLimits
    const startupSync = vi.spyOn(limits, 'syncAntigravityIdentity')
    const startupRead = vi.spyOn(limits, 'readSignInMethod')
    await h.agents.ensureReady('antigravity~work')
    await Promise.all(startupSync.mock.results.map((result) => result.value))
    await Promise.all(startupRead.mock.results.map((result) => result.value))
    const release = vi.spyOn(limits, 'releaseAfterAntigravitySwitch')
    slot.limitsReadAt = Date.now()
    liveCount = active
    await rm(antigravityTokenFile(workDir, h.platform), { force: true })
    if (observer === 'limits') await h.agents.refreshLimits('antigravity~work')
    else await h.agents.list()
    expect(h.stops()).toBe(active ? 1 : 2)
    expect(Boolean(slot.runtime)).toBe(active === 1)
    await h.agents.list()
    expect(h.agents.status('antigravity~work').signIn).toBe('required')
    expect(h.agents.status('antigravity~work').account).toBeNull()
    await h.agents.refreshLimits('antigravity~work')
    await h.agents.list()
    expect(release).toHaveBeenCalledTimes(1)
    expect(h.stops()).toBe(active ? 1 : 2)
    expect(h.launches()).toBe(2)
  })

  it.each(['startup', 'unscoped'] as const)(
    'scopes Antigravity %s cleanup across a runtime replacement',
    async (observer) => {
      const workDir = path.join(await tempFolder('kettu-agy-cleanup-'), 'work')
      const h = await createProcessHarness({
        def: ANTIGRAVITY,
        version: '1.5.32',
        runProgram: vi.fn().mockRejectedValue(new Error('unexpected usage probe')),
        addedAgents: [{ id: 'antigravity~work', name: 'Work', configDir: workDir, created: true }],
        createConnection: () =>
          ({
            closed: new Promise<void>(() => {}),
            isClosed: false,
            initialize: async () => ({
              name: 'Antigravity',
              version: '1.5.32',
              capabilities: BASE_CAPS,
              authMethods: [],
              raw: {},
            }),
            close: () => {},
          }) as unknown as AgentConnection,
      })
      track(h.agents)
      await writeAgyTokenFile(
        workDir,
        JSON.stringify({
          token: {
            access_token: 'fake-access',
            refresh_token: 'fake-refresh',
            expiry: '2099-01-01T00:00:00Z',
          },
          auth_method: 'oauth-personal',
          id_token_email: 'work@example.com',
        }),
      )
      await h.agents.list()
      const slot = (h.agents as unknown as { slot(id: string): Slot }).slot('antigravity~work')
      const limits = (h.agents as unknown as { usageLimits: UsageLimits }).usageLimits
      vi.spyOn(limits, 'syncAntigravityIdentity')
        .mockResolvedValue({ method: 'oauth-personal', accountSwitched: false })
        .mockResolvedValueOnce({
          method: 'oauth-personal',
          accountSwitched: observer === 'startup',
        })
      const entered = Promise.withResolvers<void>()
      const cleanup = Promise.withResolvers<void>()
      const accountChanged = vi
        .spyOn(h.agents.hooks, 'accountChanged')
        .mockImplementationOnce(() => {
          entered.resolve()
          return cleanup.promise
        })
      const release = vi.spyOn(limits, 'releaseAfterAntigravitySwitch')
      try {
        const observed = await h.agents.ensureReady('antigravity~work')
        if (observer === 'unscoped') void limits.releaseAfterAntigravitySwitch(slot)
        await entered.promise
        expect(slot.runtime).toBe(observed)
        expect(slot.starting).toBeNull()
        const pending = release.mock.results[0].value as Promise<void>

        await h.agents.stop('antigravity~work')
        const replacement = await h.agents.ensureReady('antigravity~work')
        expect(h.stops()).toBe(1)
        expect(h.agents.hooks.liveSessions(slot.id)).toBe(0)
        cleanup.resolve()
        await pending

        expect(slot.runtime).toBe(observer === 'startup' ? replacement : null)
        expect(h.stops()).toBe(observer === 'startup' ? 1 : 2)
        expect(h.launches()).toBe(2)
        expect(accountChanged).toHaveBeenCalledTimes(1)
        expect(release).toHaveBeenCalledTimes(1)
      } finally {
        cleanup.resolve()
      }
    },
  )

  it.each([true, false])(
    'scopes Antigravity cleanup after options removal (%s)',
    async (scoped) => {
      const workDir = path.join(await tempFolder('kettu-agy-removal-'), 'work')
      const h = await createProcessHarness({
        def: ANTIGRAVITY,
        version: '1.5.32',
        runProgram: vi.fn().mockRejectedValue(new Error('unexpected usage probe')),
        addedAgents: [{ id: 'antigravity~work', name: 'Work', configDir: workDir, created: true }],
        createConnection: () =>
          ({
            closed: new Promise<void>(() => {}),
            isClosed: false,
            initialize: async () => ({
              name: 'Antigravity',
              version: '1.5.32',
              capabilities: BASE_CAPS,
              authMethods: [],
              raw: {},
            }),
            close: () => {},
          }) as unknown as AgentConnection,
      })
      track(h.agents)
      const slot = (h.agents as unknown as { slot(id: string): Slot }).slot('antigravity~work')
      const limits = (h.agents as unknown as { usageLimits: UsageLimits }).usageLimits
      vi.spyOn(limits, 'syncAntigravityIdentity').mockResolvedValue({
        method: 'oauth-personal',
        accountSwitched: false,
      })
      const observed = await h.agents.ensureReady('antigravity~work')
      const removal = Promise.withResolvers<void>()
      const waited = vi.spyOn(timings, 'settledWithin').mockImplementationOnce((promise) => promise)
      slot.optionsRemoval = removal.promise
      const pending = scoped
        ? limits.releaseAfterAntigravitySwitch(slot, observed)
        : limits.releaseAfterAntigravitySwitch(slot)
      try {
        await vi.waitFor(() =>
          expect(waited).toHaveBeenCalledWith(removal.promise, timings.REMOVAL_WAIT_MS),
        )
        expect(slot.runtime).toBe(observed)
        expect(slot.starting).toBeNull()
        expect(h.stops()).toBe(0)

        await slot.launched!.stop({ quitting: false })
        expect(slot.runtime).toBeNull()
        const replacement = await h.agents.ensureReady('antigravity~work')
        expect(slot.runtime).toBe(replacement)
        expect(h.stops()).toBe(1)
        expect(h.launches()).toBe(2)
        expect(h.agents.hooks.liveSessions(slot.id)).toBe(0)
        removal.resolve()
        await pending

        expect(slot.runtime).toBe(scoped ? replacement : null)
        expect(h.stops()).toBe(scoped ? 1 : 2)
      } finally {
        removal.resolve()
        slot.optionsRemoval = null
        await pending
      }
    },
  )

  it('heals default Antigravity from required when a fresh local file token appears externally', async () => {
    const h = await createProcessHarness({
      def: ANTIGRAVITY,
      version: '1.5.32',
      createConnection: () =>
        ({
          closed: new Promise<void>(() => {}),
          isClosed: false,
          initialize: async () => ({
            name: 'Antigravity',
            version: '1.5.32',
            capabilities: BASE_CAPS,
            authMethods: [],
            raw: {},
          }),
          authenticate: async () => {},
          logout: async () => {},
          close: () => {},
        }) as unknown as AgentConnection,
    })
    track(h.agents)

    h.agents.authRequired('antigravity')
    expect(h.agents.status('antigravity').signIn).toBe('required')

    await writeAgyTokenFile(
      h.root,
      JSON.stringify({
        token: {
          access_token: 'ya29.default-fresh',
          refresh_token: '1//default-refresh',
          expiry: '2099-01-01T00:00:00Z',
        },
        auth_method: 'oauth-personal',
        id_token_email: 'personal@example.com',
      }),
    )
    await h.agents.list()
    expect(h.agents.status('antigravity').signIn).toBe('signed-in')
    expect(h.agents.status('antigravity').account?.email).toBe('personal@example.com')
  })

  it('deduplicates cold-start Grok _x.ai/auth/info, recycles idle Grok on forced refresh, and reloads cached_token when busy', async () => {
    let liveCount = 0
    let activeEmail: string | null = 'alice@x.ai'
    let authInfoCalls = 0
    let cachedTokenReloads = 0

    const h = await createProcessHarness({
      def: GROK,
      version: '1.0.97',
      liveSessions: () => liveCount,
      createConnection: (_hooks, launchIndex) => {
        // Each Grok process caches the account at startup unless cached_token reloads it.
        let processEmail = activeEmail
        return {
          closed: new Promise<void>(() => {}),
          isClosed: false,
          initialize: async () => ({
            name: 'Grok',
            version: '1.0.97',
            capabilities: BASE_CAPS,
            authMethods: [],
            raw: { launchIndex },
          }),
          authenticate: async (methodId: string) => {
            if (methodId === 'cached_token') {
              cachedTokenReloads++
              processEmail = activeEmail
            }
          },
          logout: async () => {},
          close: () => {},
          request: async <T>(method: string): Promise<T> => {
            if (method === '_x.ai/auth/info') {
              authInfoCalls++
              return (
                processEmail ? { methodId: 'grok.com', email: processEmail } : { methodId: null }
              ) as T
            }
            if (method === '_x.ai/billing') {
              return {
                config: {
                  currentPeriod: {
                    type: 'USAGE_PERIOD_TYPE_WEEKLY',
                    start: '2026-12-01T00:00:00Z',
                    end: '2027-01-01T00:00:00Z',
                  },
                  prepaidBalance: { val: 0 },
                  isUnifiedBillingUser: true,
                },
                subscription_tier: processEmail === 'bob@x.ai' ? 'SuperGrok' : 'X Premium',
              } as T
            }
            throw new Error(`unexpected ${method}`)
          },
        } as unknown as AgentConnection
      },
    })
    track(h.agents)

    // Cold-start forced refresh: _x.ai/auth/info must run ONCE (not twice!).
    await h.agents.refreshAccount('grok', { force: true })
    expect(h.launches()).toBe(1)
    expect(authInfoCalls).toBe(1)
    expect(h.agents.status('grok').account?.email).toBe('alice@x.ai')

    // External switch Alice -> Bob while Grok is idle: forced refresh recycles the idle process
    // and picks up Bob without a duplicate auth/info call.
    activeEmail = 'bob@x.ai'
    await h.agents.refreshAccount('grok', { force: true })
    expect(h.stops()).toBe(1)
    expect(h.launches()).toBe(2)
    expect(authInfoCalls).toBe(2)
    expect(h.agents.status('grok').account?.email).toBe('bob@x.ai')
    expect(h.agents.status('grok').account?.label).toBe('SuperGrok')

    // While a live session is active, forced refresh must NOT stop the process and must reload
    // cached_token even though the running process previously reported authenticated.
    liveCount = 1
    activeEmail = 'carol@x.ai'
    await h.agents.refreshAccount('grok', { force: true })
    expect(h.stops()).toBe(1)
    expect(cachedTokenReloads).toBe(1)
    expect(h.agents.status('grok').account?.email).toBe('carol@x.ai')
  })

  it('heals CodeBuddy external credential rewrite from credentialExpired and stops idle process on external logout', async () => {
    let activeUser: { userId: string; userName: string; userNickname: string } | null = {
      userId: 'u-1',
      userName: 'alice@example.com',
      userNickname: 'Alice',
    }
    const fetchSpy = vi.fn(async () => {
      return new Response(
        JSON.stringify({
          code: 0,
          data: {
            SubscriptionPackageName: 'Pro',
            IsPaidUser: true,
            Packages: [
              {
                PackageCode: 'TCACA_code_002_AkiJS3ZHF5',
                CycleTotalCapacity: '1000',
                CycleRemainCapacity: '800',
                CycleUsedCapacity: '200',
              },
            ],
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    })

    const h = await createProcessHarness({
      def: CODEBUDDY,
      version: '2.190.0',
      fetch: fetchSpy as unknown as typeof globalThis.fetch,
      createConnection: () => {
        const snapshot = activeUser
        return {
          closed: new Promise<void>(() => {}),
          isClosed: false,
          initialize: async () => ({
            name: 'CodeBuddy',
            version: '2.190.0',
            capabilities: BASE_CAPS,
            authMethods: [],
            raw: {},
          }),
          authenticate: async () => {},
          logout: async () => {},
          close: () => {},
          request: async <T>(method: string): Promise<T> => {
            if (method === '_codebuddy.ai/getUserInfo') {
              return (snapshot ? { userInfo: snapshot } : {}) as T
            }
            throw new Error(`unexpected ${method}`)
          },
        } as unknown as AgentConnection
      },
    })
    track(h.agents)

    const authFile = codebuddyCredentialFile({}, h.root, h.platform)
    const markerFile = codebuddyLogoutMarkerFile(authFile)
    await mkdir(path.dirname(authFile), { recursive: true })
    await writeFile(
      authFile,
      JSON.stringify({
        auth: {
          accessToken: 'cb-token-1',
          domain: 'www.codebuddy.ai',
          expiresAt: Date.now() + 3_600_000,
        },
        account: { uid: 'u-1', nickname: 'Alice' },
      }),
      'utf8',
    )

    await h.agents.refreshAccount('codebuddy', { force: true })
    expect(h.launches()).toBe(1)
    expect(h.agents.status('codebuddy').signIn).toBe('signed-in')
    expect(h.agents.status('codebuddy').account?.email).toBe('alice@example.com')

    // Mark 401 credentialExpired: unchanged file on disk keeps required + credentialExpired.
    h.agents.authRequired('codebuddy', { credentialExpired: true })
    await h.agents.refreshAccount('codebuddy', { force: true })
    expect(h.agents.status('codebuddy').signIn).toBe('required')
    expect(h.agents.status('codebuddy').credentialExpired).toBe(true)
    expect(h.stops()).toBe(0)

    // External re-login rewrites credential file to Bob -> lifts credentialExpired, stops stale
    // idle codebuddy process, launches fresh one, and reads Bob + limits.
    activeUser = { userId: 'u-2', userName: 'bob@example.com', userNickname: 'Bob' }
    await writeFile(
      authFile,
      JSON.stringify({
        auth: {
          accessToken: 'cb-token-2-fresh',
          domain: 'www.codebuddy.ai',
          expiresAt: Date.now() + 3_600_000,
        },
        account: { uid: 'u-2', nickname: 'Bob' },
      }),
      'utf8',
    )
    await h.agents.refreshAccount('codebuddy', { force: true })
    expect(h.stops()).toBe(1)
    expect(h.launches()).toBe(2)
    expect(h.agents.status('codebuddy').signIn).toBe('signed-in')
    expect(h.agents.status('codebuddy').credentialExpired).toBeUndefined()
    expect(h.agents.status('codebuddy').account?.email).toBe('bob@example.com')

    // External logout writes .logged-out marker while running -> stops idle process & signs out.
    await writeFile(markerFile, 'logged-out', 'utf8')
    await h.agents.refreshAccount('codebuddy', { force: true })
    expect(h.stops()).toBe(2)
    expect(h.agents.status('codebuddy').signIn).toBe('required')
    expect(h.agents.status('codebuddy').account).toBeNull()
  })

  it('recycles idle Cursor ACP runtime on external account switch and external logout', async () => {
    let about: { userEmail: string | null; subscriptionTier?: string } = {
      userEmail: 'alice@cursor.test',
      subscriptionTier: 'Pro',
    }
    const h = await createProcessHarness({
      def: CURSOR,
      version: '2026.12.15',
      runProgram: async () => ({
        code: 0,
        signal: null,
        output: new TextRing(4096),
        stdout: JSON.stringify(about),
        timedOut: false,
        aborted: false,
      }),
      fetch: vi.fn(async () => new Response('{}', { status: 200 })) as unknown as typeof fetch,
      createConnection: () =>
        ({
          closed: new Promise<void>(() => {}),
          isClosed: false,
          initialize: async () => ({
            name: 'Cursor',
            version: '2026.12.15',
            capabilities: BASE_CAPS,
            authMethods: [],
            raw: {},
          }),
          authenticate: async () => {},
          logout: async () => {},
          close: () => {},
        }) as unknown as AgentConnection,
    })
    track(h.agents)

    await h.agents.ensureReady('cursor')
    const usageLimits = (
      h.agents as unknown as {
        usageLimits: { readCursorSignIn(slot: unknown): Promise<unknown> }
        slot(id: string): unknown
      }
    ).usageLimits
    const slot = (h.agents as unknown as { slot(id: string): unknown }).slot('cursor')

    await usageLimits.readCursorSignIn(slot)
    expect(h.agents.status('cursor').account?.email).toBe('alice@cursor.test')
    expect(h.stops()).toBe(0)

    // External switch Alice -> Bob stops idle cursor-agent acp process.
    about = { userEmail: 'bob@cursor.test', subscriptionTier: 'Pro' }
    await usageLimits.readCursorSignIn(slot)
    expect(h.stops()).toBe(1)
    expect(h.agents.status('cursor').account?.email).toBe('bob@cursor.test')

    // Re-launch, then external logout stops idle cursor-agent acp and marks required.
    await h.agents.ensureReady('cursor')
    about = { userEmail: null }
    await usageLimits.readCursorSignIn(slot)
    expect(h.stops()).toBe(2)
    expect(h.agents.status('cursor').signIn).toBe('required')
    expect(h.agents.status('cursor').account).toBeNull()
  })

  it('recycles idle OpenCode runtime, lifts credentialExpired, and detects within-provider account switches', async () => {
    let connectedAccount: { id: string; label: string; active: boolean } = {
      id: 'acct-1',
      label: 'alice@example.com',
      active: true,
    }
    const h = await createProcessHarness({
      def: OPENCODE,
      version: '1.1.0',
      protocolKey: 'acp-folders',
      createConnection: () =>
        ({
          closed: new Promise<void>(() => {}),
          isClosed: false,
          initialize: async () => ({
            name: 'OpenCode',
            version: '1.1.0',
            capabilities: BASE_CAPS,
            authMethods: [],
            raw: {},
          }),
          authenticate: async () => {},
          logout: async () => {},
          close: () => {},
        }) as unknown as AgentConnection,
    })
    track(h.agents)

    // Stub openCodeClient().providers() to simulate external OpenCode DB auth switches.
    vi.spyOn(
      h.agents as unknown as { openCodeClient(): { providers(): Promise<unknown[]> } },
      'openCodeClient',
    ).mockImplementation(() => ({
      providers: async () => [
        {
          id: 'openai',
          name: 'OpenAI',
          accounts: [
            {
              id: connectedAccount.id,
              label: connectedAccount.label,
              needsAuth: false,
              active: connectedAccount.active,
            },
          ],
          usage: null,
        },
      ],
    }))

    await h.agents.ensureReady('opencode')
    await h.agents.refreshAccount('opencode', { force: true })
    expect(h.agents.status('opencode').signIn).toBe('signed-in')
    expect(h.stops()).toBe(0)

    // Expire credentials, then switch active account inside OpenAI provider externally:
    // forced refresh must lift credentialExpired, mark options dirty, and stop idle opencode runtime.
    h.agents.authRequired('opencode', { credentialExpired: true })
    connectedAccount = { id: 'acct-2', label: 'bob@example.com', active: true }
    await h.agents.refreshAccount('opencode', { force: true })
    expect(h.agents.status('opencode').signIn).toBe('signed-in')
    expect(h.agents.status('opencode').credentialExpired).toBeUndefined()
    expect(h.stops()).toBe(1)
    expect(h.accountChangedEvents).toContain('opencode')
  })

  it('builds accurate auth watch targets for Claude, Antigravity, CodeBuddy, Cursor and keys OpenCode accounts deterministically', () => {
    const claudeDefault = claudeAuthWatchTargets({
      env: {},
      home: '/home/dev',
      platform: 'linux',
    })
    expect(claudeDefault).toEqual([
      {
        dir: '/home/dev/.claude',
        names: ['settings.json', 'settings.local.json', '.credentials.json'],
      },
      { dir: '/home/dev', names: ['.claude.json'] },
    ])

    const claudeCustom = claudeAuthWatchTargets({
      env: { CLAUDE_CONFIG_DIR: '/custom/claude' },
      home: '/home/dev',
      platform: 'linux',
    })
    expect(claudeCustom).toEqual([
      {
        dir: '/custom/claude',
        names: ['settings.json', 'settings.local.json', '.credentials.json', '.claude.json'],
      },
    ])

    const agyTargets = antigravityAuthWatchTargets('/home/dev', 'linux')
    expect(agyTargets).toEqual([
      {
        dir: '/home/dev/.gemini/antigravity-cli',
        names: [
          'antigravity-oauth-token-unified',
          AGY_TOKEN_FILENAME,
          'jetski-standalone-oauth-token',
        ],
      },
      {
        dir: '/home/dev/.gemini/antigravity-cli/cache',
        names: ['acp-auth-state.json'],
      },
    ])

    const cbTargets = codebuddyAuthWatchTargets({
      env: {},
      home: '/home/dev',
      platform: 'darwin',
    })
    expect(cbTargets[0]?.names).toEqual([
      'Tencent-Cloud.coding-copilot.info',
      'Tencent-Cloud.coding-copilot.info.logged-out',
    ])

    const cursorTargets = cursorAuthWatchTargets({
      env: {},
      home: '/home/dev',
      platform: 'darwin',
    })
    expect(cursorTargets).toEqual([
      { dir: '/home/dev/.cursor', names: ['auth.json', 'auth.dpapi'] },
    ])

    const keyA = openCodeConnectedAccountsKey([
      {
        id: 'openai',
        name: 'OpenAI',
        accounts: [{ id: 'a1', label: 'A', needsAuth: false, active: true }],
        usage: null,
      } as never,
    ])
    const keyB = openCodeConnectedAccountsKey([
      {
        id: 'openai',
        name: 'OpenAI',
        accounts: [{ id: 'a2', label: 'B', needsAuth: false, active: true }],
        usage: null,
      } as never,
    ])
    expect(keyA).not.toBe(keyB)
  })
})
