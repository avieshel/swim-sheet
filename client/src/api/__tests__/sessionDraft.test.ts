import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import type { User } from '@supabase/supabase-js'

const mockUser = vi.hoisted(() => ({ user: { id: 'u1', is_anonymous: false } as unknown as User }))

vi.mock('../supabase', () => ({
  supabase: { functions: { invoke: vi.fn() }, auth: { getSession: vi.fn() } },
  getCurrentUser: () => mockUser.user,
}))

vi.mock('../../config', () => ({
  config: { getSupabaseUrl: () => 'https://example.supabase.co', getSupabaseAnonKey: () => 'anon-key' },
}))

vi.mock('../../db/dao', () => ({
  getAllSwimmers: vi.fn(),
}))

vi.mock('../../services/settingsService', () => ({
  settingsService: { getSettings: vi.fn(), getEquipmentOptions: vi.fn() },
}))

vi.mock('../../services/sessionService', () => ({
  sessionService: { list: vi.fn() },
}))

vi.mock('../drills', () => ({
  getSessionDrills: vi.fn(),
  listLibraryDrills: vi.fn(),
}))

const mockApply = vi.hoisted(() => ({ applySessionDraft: vi.fn() }))

vi.mock('../../services/sessionDraft/apply', () => ({
  applySessionDraft: (draft: unknown, options?: unknown) => mockApply.applySessionDraft(draft, options),
  draftTotalDistance: () => 100,
}))

const mockAnalytics = vi.hoisted(() => ({ track: vi.fn() }))
vi.mock('../../services/analyticsEvents', () => ({
  Events: {
    AiDraftRequested: (source: string) => ({ name: 'ai_draft_requested', properties: { source } }),
    AiDraftGenerated: (drillCount: number, totalDistance: number, source: string) => ({
      name: 'ai_draft_generated',
      properties: { drill_count: drillCount, total_distance: totalDistance, source },
    }),
    AiDraftAccepted: (drillCount: number) => ({ name: 'ai_draft_accepted', properties: { drill_count: drillCount } }),
    AiDraftRejected: () => ({ name: 'ai_draft_rejected' }),
    AiDraftFailed: (errorKind: string) => ({ name: 'ai_draft_failed', properties: { error_kind: errorKind } }),
  },
  analytics: { track: mockAnalytics.track },
}))

import { supabase } from '../supabase'
import { getAllSwimmers } from '../../db/dao'
import { settingsService } from '../../services/settingsService'
import { sessionService } from '../../services/sessionService'
import { getSessionDrills, listLibraryDrills } from '../drills'
import { prepareSessionDraft, requestSessionDraft, requestSessionDraftStream, applySessionDraft, type PreparedSessionDraft } from '../sessionDraft'
import type { SessionDraftV1 } from '../../../../shared/sessionDraft/types'
import { defaultSessionDraftConfig } from '../../../../shared/sessionDraft/config'
import type { LibraryDrill } from '../../db/schema'

const invoke = supabase.functions.invoke as unknown as ReturnType<typeof vi.fn>

function validDraft(): SessionDraftV1 {
  return {
    schemaVersion: 1,
    session: { name: 'Tuesday Endurance' },
    drills: [{ name: 'Warmup', repeatCount: 1, items: [{ distance: 100, stroke: 'freestyle', repeatCount: 2 }] }],
  }
}

// Mirrors the real supabase-js failure: error.context is the fetch Response.
function httpError(status: number, body: Record<string, unknown>, headers: Record<string, string> = {}) {
  return {
    data: null,
    error: {
      context: new Response(JSON.stringify(body), {
        status,
        headers: { 'Content-Type': 'application/json', ...headers },
      }),
    },
  }
}

function prepared(overrides: Partial<PreparedSessionDraft> = {}): PreparedSessionDraft {
  return {
    prompt: 'A set',
    seed: { schemaVersion: 1, session: { name: '' }, drills: [] },
    context: { poolLength: 25, distanceUnits: 'm', groupNames: [], equipmentOptions: ['fins'], recentSessions: [] },
    removedCategories: [],
    knownSwimmerNames: [],
    libraryDrillMap: {}, slugToLibraryId: {},
    ...overrides,
  }
}

beforeEach(() => {
  vi.clearAllMocks()
  mockUser.user = { id: 'u1', is_anonymous: false } as unknown as User
  vi.mocked(getAllSwimmers).mockResolvedValue([
    { name: 'Emma', group: 'Squad A' },
    { name: 'Liam', group: 'Squad A' },
  ])
  vi.mocked(settingsService.getSettings).mockResolvedValue({
    team_name: '', coach_name: '', team_names: [], pool_length: 25, distance_units: 'm',
    notification_enabled: true, sync_interval: 30000, theme: 'auto', font_size: 'medium',
    auto_save: true, data_retention_days: 90,
  })
  vi.mocked(settingsService.getEquipmentOptions).mockResolvedValue(['fins', 'kickboard'])
  vi.mocked(sessionService.list).mockResolvedValue([])
  vi.mocked(getSessionDrills).mockResolvedValue([])
  vi.mocked(listLibraryDrills).mockResolvedValue([])
})

describe('prepareSessionDraft', () => {
  it('builds a context from settings, groups, and equipment (filtered to valid ids)', async () => {
    const prepared = await prepareSessionDraft('Plan a set for Emma and Liam')
    expect(prepared.context.poolLength).toBe(25)
    expect(prepared.context.groupNames).toEqual(['Squad A'])
    expect(prepared.context.equipmentOptions).toEqual(['fins'])
    expect(prepared.context.recentSessions).toEqual([])
    // No swimmer names leak into context.
    expect(JSON.stringify(prepared.context)).not.toContain('Emma')
    expect(prepared.removedCategories).toContain('known_name')
    expect(prepared.prompt).toBe('Plan a set for [removed] and [removed]')
  })

  it('drops malformed recent-session drills instead of failing the request', async () => {
    vi.mocked(sessionService.list).mockResolvedValue([
      { id: 's1' } as unknown as Awaited<ReturnType<typeof sessionService.list>>,
    ])
    vi.mocked(getSessionDrills).mockResolvedValue([
      { distance: 0, stroke: 'freestyle', repeatCount: 1 },
      { distance: 100, stroke: 'backstroke', repeatCount: 4 },
    ] as unknown as Awaited<ReturnType<typeof getSessionDrills>>)
    const preparedResult = await prepareSessionDraft('Plan a set')
    expect(preparedResult.context.recentSessions).toEqual([
      { totalDistance: 100, drills: [{ distance: 100, stroke: 'backstroke', repeatCount: 4 }] },
    ])
  })
})

describe('requestSessionDraft', () => {
  it('refuses an empty sanitized prompt without calling the function', async () => {
    const result = await requestSessionDraft({
      prompt: '', seed: { schemaVersion: 1, session: { name: '' }, drills: [] },
      context: { poolLength: 25, distanceUnits: 'm', groupNames: [], equipmentOptions: ['fins'], recentSessions: [] },
      removedCategories: [], knownSwimmerNames: [], libraryDrillMap: {}, slugToLibraryId: {},
    })
    expect(result.outcome).toBe('invalid')
    expect(invoke).not.toHaveBeenCalled()
  })

  it('refuses an over-long prompt without calling the function', async () => {
    const result = await requestSessionDraft(
      prepared({ prompt: 'x'.repeat(defaultSessionDraftConfig.limits.maxPromptLength + 1) }),
    )
    expect(result.outcome).toBe('invalid')
    expect(invoke).not.toHaveBeenCalled()
  })

  it('rejects anonymous users before any network call', async () => {
    mockUser.user = { id: 'u1', is_anonymous: true } as unknown as User
    const result = await requestSessionDraft({
      prompt: 'A set', seed: { schemaVersion: 1, session: { name: '' }, drills: [] },
      context: { poolLength: 25, distanceUnits: 'm', groupNames: [], equipmentOptions: ['fins'], recentSessions: [] },
      removedCategories: [], knownSwimmerNames: [], libraryDrillMap: {}, slugToLibraryId: {},
    })
    expect(result).toEqual({ outcome: 'auth' })
    expect(invoke).not.toHaveBeenCalled()
  })

  it('maps a 401 to auth (reading status from the error context Response)', async () => {
    invoke.mockResolvedValue(httpError(401, { error: 'unauthorized' }))
    expect(await requestSessionDraft(prepared())).toEqual({ outcome: 'auth' })
  })

  it('maps a 429 to rate_limited with the echoed retry seconds', async () => {
    invoke.mockResolvedValue(httpError(429, { error: 'rate_limited', retry_after_seconds: 120 }))
    expect(await requestSessionDraft(prepared())).toEqual({ outcome: 'rate_limited', retryAfterSeconds: 120 })
  })

  it('reads retry seconds from the Retry-After header when the body omits them', async () => {
    invoke.mockResolvedValue(httpError(429, { error: 'rate_limited' }, { 'Retry-After': '90' }))
    expect(await requestSessionDraft(prepared())).toEqual({ outcome: 'rate_limited', retryAfterSeconds: 90 })
  })

  it('distinguishes an upstream provider rate limit from the user quota', async () => {
    invoke.mockResolvedValue(httpError(429, { error: 'provider_rate_limited', retry_after_seconds: 30 }))
    expect(await requestSessionDraft(prepared())).toEqual({ outcome: 'provider_rate_limited', retryAfterSeconds: 30 })
  })

  it('falls back to the configured window when a 429 carries no retry hint', async () => {
    invoke.mockResolvedValue(httpError(429, { error: 'rate_limited' }))
    expect(await requestSessionDraft(prepared())).toEqual({
      outcome: 'rate_limited',
      retryAfterSeconds: defaultSessionDraftConfig.limits.rateLimitFallbackSeconds,
    })
  })

  it('maps a 5xx to provider', async () => {
    invoke.mockResolvedValue(httpError(502, { error: 'provider_error' }))
    expect(await requestSessionDraft(prepared())).toEqual({ outcome: 'provider' })
  })

  it('maps a 503 provider-unavailable response to provider', async () => {
    invoke.mockResolvedValue(httpError(503, { error: 'provider_unavailable' }))
    expect(await requestSessionDraft(prepared())).toEqual({ outcome: 'provider' })
  })

  it('treats a statusless error as network', async () => {
    invoke.mockResolvedValue({ data: null, error: {} })
    expect(await requestSessionDraft(prepared())).toEqual({ outcome: 'network' })
  })

  it('treats an invalid payload as invalid', async () => {
    invoke.mockResolvedValue({ data: { schemaVersion: 2 }, error: null })
    const result = await requestSessionDraft({
      prompt: 'A set', seed: { schemaVersion: 1, session: { name: '' }, drills: [] },
      context: { poolLength: 25, distanceUnits: 'm', groupNames: [], equipmentOptions: ['fins'], recentSessions: [] },
      removedCategories: [], knownSwimmerNames: [], libraryDrillMap: {}, slugToLibraryId: {},
    })
    expect(result.outcome).toBe('invalid')
  })

  it('returns a validated draft', async () => {
    invoke.mockResolvedValue({ data: { outcome: 'draft', draft: validDraft() }, error: null })
    const result = await requestSessionDraft({
      prompt: 'A set', seed: { schemaVersion: 1, session: { name: '' }, drills: [] },
      context: { poolLength: 25, distanceUnits: 'm', groupNames: [], equipmentOptions: ['fins'], recentSessions: [] },
      removedCategories: [], knownSwimmerNames: [], libraryDrillMap: {}, slugToLibraryId: {},
    })
    expect(result).toEqual({ outcome: 'draft', draft: validDraft() })
  })

  it('returns a not_actionable result', async () => {
    invoke.mockResolvedValue({ data: { outcome: 'not_actionable', message: 'Not a session.' }, error: null })
    const result = await requestSessionDraft({
      prompt: 'What is the weather', seed: { schemaVersion: 1, session: { name: '' }, drills: [] },
      context: { poolLength: 25, distanceUnits: 'm', groupNames: [], equipmentOptions: ['fins'], recentSessions: [] },
      removedCategories: [], knownSwimmerNames: [], libraryDrillMap: {}, slugToLibraryId: {},
    })
    expect(result).toEqual({ outcome: 'not_actionable', message: 'Not a session.' })
  })

  it('blocks output containing a known swimmer name', async () => {
    invoke.mockResolvedValue({
      data: { outcome: 'draft', draft: { ...validDraft(), session: { name: "Emma's set" } } },
      error: null,
    })
    const result = await requestSessionDraft({
      prompt: 'A set', seed: { schemaVersion: 1, session: { name: '' }, drills: [] },
      context: { poolLength: 25, distanceUnits: 'm', groupNames: [], equipmentOptions: ['fins'], recentSessions: [] },
      removedCategories: [], knownSwimmerNames: ['Emma'],
      libraryDrillMap: {}, slugToLibraryId: {},
    })
    expect(result).toEqual({ outcome: 'privacy' })
  })
})

describe('applySessionDraft (api wrapper)', () => {
  it('delegates to the service with the draft', async () => {
    mockApply.applySessionDraft.mockResolvedValue({ outcome: 'created', sessionId: 's1' })
    const result = await applySessionDraft(validDraft())
    expect(mockApply.applySessionDraft).toHaveBeenCalledWith(validDraft(), {})
    expect(result).toEqual({ outcome: 'created', sessionId: 's1' })
  })
})

describe('requestSessionDraftStream', () => {
  const getSession = supabase.auth.getSession as unknown as ReturnType<typeof vi.fn>
  const fetchMock = vi.fn()
  const url = 'https://example.supabase.co/functions/v1/ai-session-harness'

  function sseResponse(frames: object[], status = 200): Response {
    const encoder = new TextEncoder()
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const frame of frames) {
          controller.enqueue(encoder.encode(`data: ${JSON.stringify(frame)}\n\n`))
        }
        controller.close()
      },
    })
    return new Response(body, { status, headers: { 'Content-Type': 'text/event-stream' } })
  }

  beforeEach(() => {
    vi.stubGlobal('fetch', fetchMock)
    fetchMock.mockReset()
    getSession.mockReset()
    getSession.mockResolvedValue({ data: { session: { access_token: 'jwt' } } })
    mockAnalytics.track.mockReset()
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('negotiates SSE and streams delta frames then a done frame', async () => {
    const draft = validDraft()
    const fullJson = JSON.stringify({ outcome: 'draft', draft })
    fetchMock.mockResolvedValueOnce(
      sseResponse([
        { type: 'delta', text: fullJson.slice(0, 10) },
        { type: 'delta', text: fullJson.slice(10) },
        { type: 'done', result: { outcome: 'draft', draft } },
      ]),
    )

    const onDelta = vi.fn()
    const onDone = vi.fn()
    const onError = vi.fn()
    await requestSessionDraftStream(prepared(), { onDelta, onDone, onError })

    expect(fetchMock).toHaveBeenCalledTimes(1)
    const [calledUrl, opts] = fetchMock.mock.calls[0] as [string, { headers: Record<string, string>; signal?: AbortSignal }]
    expect(calledUrl).toBe(url)
    expect(opts.headers.Accept).toBe('text/event-stream')
    expect(opts.headers.Authorization).toBe('Bearer jwt')
    expect(opts.headers.apikey).toBe('anon-key')
    expect(onDelta).toHaveBeenCalledTimes(2)
    expect(onDelta).toHaveBeenNthCalledWith(1, fullJson.slice(0, 10))
    expect(onDone).toHaveBeenCalledWith({ outcome: 'draft', draft })
    expect(onError).not.toHaveBeenCalled()
  })

  it('rejects anonymous users before any fetch', async () => {
    mockUser.user = { id: 'u1', is_anonymous: true } as unknown as User
    const onError = vi.fn()
    await requestSessionDraftStream(prepared(), { onError })
    expect(onError).toHaveBeenCalledWith({ outcome: 'auth' })
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('uses the configured URL and anon key for the raw fetch', async () => {
    fetchMock.mockResolvedValueOnce(sseResponse([{ type: 'done', result: { outcome: 'not_actionable', message: 'x' } }]))
    await requestSessionDraftStream(prepared(), {})
    const [calledUrl, opts] = fetchMock.mock.calls[0] as [string, { headers: Record<string, string> }]
    expect(calledUrl).toBe(url)
    expect(opts.headers.apikey).toBe('anon-key')
  })

  it('reports network when fetch rejects', async () => {
    fetchMock.mockRejectedValueOnce(new Error('offline'))
    const onError = vi.fn()
    await requestSessionDraftStream(prepared(), { onError })
    expect(onError).toHaveBeenCalledWith({ outcome: 'network' })
  })

  it('maps a non-ok response through the shared error mapping', async () => {
    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ error: 'unauthorized' }), {
        status: 401,
        headers: { 'Content-Type': 'application/json' },
      }),
    )
    const onError = vi.fn()
    await requestSessionDraftStream(prepared(), { onError })
    expect(onError).toHaveBeenCalledWith({ outcome: 'auth' })
  })

  it('delivers an error frame as onError', async () => {
    fetchMock.mockResolvedValueOnce(sseResponse([{ type: 'error', outcome: 'provider' }]))
    const onError = vi.fn()
    await requestSessionDraftStream(prepared(), { onError })
    expect(onError).toHaveBeenCalledWith({ outcome: 'provider' })
  })

  it('carries retry seconds from a provider rate-limit error frame', async () => {
    fetchMock.mockResolvedValueOnce(sseResponse([{ type: 'error', outcome: 'provider_rate_limited', retryAfterSeconds: 30 }]))
    const onError = vi.fn()
    await requestSessionDraftStream(prepared(), { onError })
    expect(onError).toHaveBeenCalledWith({ outcome: 'provider_rate_limited', retryAfterSeconds: 30 })
  })

  it('shapes an invalid done payload to onDone invalid', async () => {
    fetchMock.mockResolvedValueOnce(sseResponse([{ type: 'done', result: { outcome: 'bogus' } }]))
    const onDone = vi.fn()
    await requestSessionDraftStream(prepared(), { onDone })
    expect(onDone).toHaveBeenCalledWith(expect.objectContaining({ outcome: 'invalid' }))
  })

  it('forwards an abort signal to fetch', async () => {
    fetchMock.mockResolvedValueOnce(
      sseResponse([{ type: 'delta', text: 'hi' }, { type: 'done', result: { outcome: 'not_actionable', message: 'x' } }]),
    )
    const ac = new AbortController()
    await requestSessionDraftStream(prepared(), {}, ac.signal)
    const opts = fetchMock.mock.calls[0][1] as { signal?: AbortSignal }
    expect(opts.signal).toBe(ac.signal)
  })

  it('does not emit AI draft failure on abort', async () => {
    const abortError = new DOMException('aborted', 'AbortError')
    fetchMock.mockRejectedValueOnce(abortError)
    const onError = vi.fn()
    const ac = new AbortController()
    ac.abort()

    await requestSessionDraftStream(prepared(), { onError }, ac.signal)

    expect(onError).not.toHaveBeenCalled()
    expect(mockAnalytics.track).not.toHaveBeenCalledWith(
      expect.objectContaining({ name: 'ai_draft_failed' }),
    )
  })

  it('emits network failure when stream ends without terminal frame', async () => {
    fetchMock.mockResolvedValueOnce(sseResponse([{ type: 'delta', text: '{"outcome":"draft"' }]))
    const onError = vi.fn()
    const onDone = vi.fn()

    await requestSessionDraftStream(prepared(), { onError, onDone })

    expect(onDone).not.toHaveBeenCalled()
    expect(onError).toHaveBeenCalledWith({ outcome: 'network' })
    expect(mockAnalytics.track).toHaveBeenCalledWith({
      name: 'ai_draft_failed',
      properties: { error_kind: 'network' },
    })
  })
})

describe('buildLibraryCandidates payload', () => {
  function fixtureDrills(): LibraryDrill[] {
    const make = (id: string, name: string, slug: string, popularity: number, heName?: string): LibraryDrill => ({
      id,
      name,
      slug,
      popularity,
      heName,
      stroke: 'freestyle',
      distance: 100,
      repeatCount: 1,
      source: 'builtin',
      createdAt: '2024-01-01T00:00:00.000Z',
      updatedAt: '2024-01-01T00:00:00.000Z',
    })
    const drills: LibraryDrill[] = [
      make('lib-1', 'Single Arm Pull', 'single-arm-pull', 90, 'שחייה ביד אחת'),
      make('lib-2', 'Kick With Board', 'kick-with-board', 80),
    ]
    // Ensure well over the brief's >12 assertion and below maxAvailableDrills.
    for (let i = 3; i <= 20; i++) {
      drills.push(make(`lib-${i}`, `Drill ${i}`, `drill-${i}`, 100 - i))
    }
    return drills
  }

  it('candidate carries slug, popularity, heName', async () => {
    vi.mocked(listLibraryDrills).mockResolvedValue(fixtureDrills())
    const prepared = await prepareSessionDraft('4x50 יד-יד')
    const cand = prepared.context.libraryCandidates!.find((c) => c.slug === 'single-arm-pull')!
    expect(cand.popularity).toBeGreaterThan(0)
    expect(cand.heName).toBe('שחייה ביד אחת')
  })

  it('availableDrills lists all drills and is bounded; slugToLibraryId maps slug', async () => {
    vi.mocked(listLibraryDrills).mockResolvedValue(fixtureDrills())
    const prepared = await prepareSessionDraft('x')
    expect(prepared.context.availableDrills!.length).toBeGreaterThan(12)
    expect(prepared.context.availableDrills!.length).toBeLessThanOrEqual(
      defaultSessionDraftConfig.limits.maxAvailableDrills,
    )
    expect(prepared.slugToLibraryId['single-arm-pull']).toBe('lib-1')
  })

  it('every candidate has a defined non-empty slug and popularity; slugToLibraryId covers the full set', async () => {
    vi.mocked(listLibraryDrills).mockResolvedValue(fixtureDrills())
    const prepared = await prepareSessionDraft('x')
    const candidates = prepared.context.libraryCandidates!
    expect(candidates.length).toBeGreaterThan(0)
    for (const c of candidates) {
      expect(c.slug).toBeTruthy()
      expect(typeof c.popularity === 'number' && c.popularity > 0).toBe(true)
    }
    const ids = prepared.slugToLibraryId
    for (const c of candidates) {
      expect(ids[c.slug]).toBeTruthy()
    }
  })

  it('skips library drills whose stroke is not supported rather than failing the request', async () => {
    const good = fixtureDrills()
    const bad: LibraryDrill = {
      ...good[0],
      id: 'lib-bad',
      name: 'Broken Drill',
      slug: 'broken-drill',
      stroke: '',
    }
    vi.mocked(listLibraryDrills).mockResolvedValue([...good, bad])
    const prepared = await prepareSessionDraft('x')
    const candidates = prepared.context.libraryCandidates!
    expect(candidates.find((c) => c.slug === 'broken-drill')).toBeUndefined()
    expect(candidates.length).toBeGreaterThan(0)
    // No candidate may carry an unsupported stroke.
    for (const c of candidates) {
      expect((defaultSessionDraftConfig.strokeValues as readonly string[]).includes(c.stroke)).toBe(true)
    }
  })
})
