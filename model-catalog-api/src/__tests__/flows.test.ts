import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

const { mockQuery, mockMutate } = vi.hoisted(() => ({ mockQuery: vi.fn(), mockMutate: vi.fn() }))
vi.mock('../hasura/client.js', () => ({
  readClient: { query: mockQuery },
  getWriteClient: vi.fn(() => ({ mutate: mockMutate })),
  gql: (strings: TemplateStringsArray, ...values: unknown[]) =>
    strings.reduce((text, part, index) => text + part + (values[index] ?? ''), ''),
}))

import {
  custom_flows_post,
  custom_flows_id_availability_get,
  custom_flows_id_settings_get,
  warnIfAdapterSecretMissing,
  planRegistration,
  buildRows,
  registrationMutation,
  yesterdayUtc,
  usernameFromBearer,
  toPgTextArray,
  FlowError,
} from '../flows.js'

const bearer = (claims: Record<string, unknown>) =>
  `Bearer h.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.s`
const ALICE = bearer({ 'tapis/username': 'alice' })

const BODY = () => ({
  software: { label: 'Semantic Sensemaking' },
  version: { label: 'a23bfc5', version_id: 'a23bfc5' },
  configuration: { id: 'https://w3id.org/okn/i/mint/dictionary', label: 'Dictionary' },
  inputs: [
    { key: 'corpus', label: 'Documents', format: 'folder', standard_variable: 'sv:text' },
    { key: 'lexicon', label: 'Lexicon', standard_variable: 'sv:terms', optional: true },
  ],
  steps: [
    { position: 1, etl_process_id: 'p:ingest', wires: [{ to: { input: 0 }, from: { flow_input: 'corpus' } }] },
    {
      position: 2, etl_process_id: 'p:score', settings: { top_n: 25 },
      wires: [{ to: { input: 0 }, from: { step: 1, output: 0 } }, { to: { input: 1 }, from: { flow_input: 'lexicon' } }],
    },
  ],
  outputs: [{ step: 2, output: 0, label: 'Term counts' }, { step: 2, value: 'job_uuid' }],
  thread_bindings: { region: { input: 'corpus' }, start_date: { setting: 'start' } },
})

const PIECES = {
  'p:ingest': { settings: ['start'], setting_details: { start: { type: 'string', default: '2024-01-01' } }, output_contracts: {} },
  'p:score': {
    settings: ['top_n', 'start'],
    setting_details: { top_n: { type: 'integer', default: 10, description: 'How many' }, start: {} },
    output_contracts: { '0': { standard_variable_uri: 'sv:counts', format: 'csv' } },
  },
}
const C = 'https://w3id.org/okn/i/mint/dictionary'

function makeReply() {
  const reply: any = { _status: 0, _body: undefined }
  reply.code = (status: number) => { reply._status = status; return reply }
  reply.send = (body: unknown) => { reply._body = body; return reply }
  return reply
}
const makeReq = (body: unknown, authorization: string | undefined = ALICE) =>
  ({ body, headers: { authorization }, log: { error: vi.fn() } })

function adapterAnswers(answer: unknown, status = 200) {
  const fetchMock = vi.fn().mockResolvedValue({ ok: status >= 200 && status < 300, status, json: async () => answer })
  vi.stubGlobal('fetch', fetchMock)
  return fetchMock
}

beforeEach(() => {
  mockQuery.mockReset(); mockMutate.mockReset()
  process.env.SVO_ADAPTER_API_URL = 'https://adapter.example/'
  delete process.env.SVO_ADAPTER_INTERNAL_SERVICE_SECRET
  mockQuery.mockResolvedValue({ data: { modelcatalog_software_by_pk: null, modelcatalog_software_version_by_pk: null } })
  mockMutate.mockResolvedValue({ data: {} })
})
afterEach(() => { vi.unstubAllGlobals() })

describe('what is sent to the adapter to check', () => {
  it('names each flow input by the id it will have in the catalog', () => {
    const plan = planRegistration(BODY())
    expect(plan.inputIds).toEqual({ corpus: `${C}_input_1`, lexicon: `${C}_input_2` })
    expect(plan.check.inputs[0]).toEqual({ id: `${C}_input_1`, contract: { standard_variable_uri: 'sv:text', format: 'folder' } })
    expect(plan.check.steps[1].wires[1]).toEqual({ to: { input: 1 }, from: { flow_input: `${C}_input_2` } })
    expect(plan.check.outputs).toEqual([{ step: 2, output: 0 }, { step: 2, value: 'job_uuid' }])
  })

  it('marks an optional flow input, so the adapter can hold it to feeding settings only', () => {
    const plan = planRegistration(BODY())
    expect(plan.check.inputs[0]).not.toHaveProperty('optional')
    expect(plan.check.inputs[1]).toEqual({
      id: `${C}_input_2`, contract: { standard_variable_uri: 'sv:terms', format: null }, optional: true,
    })
  })

  it('accepts a flow input that names only a format', () => {
    const body = { ...BODY(), inputs: [{ key: 'budget', label: 'Budget', format: 'cbc-mf6' }] }
    const plan = planRegistration({ ...body, steps: [{ position: 1, etl_process_id: 'p:ingest', wires: [{ to: { input: 0 }, from: { flow_input: 'budget' } }] }], outputs: [] } as any)
    expect(plan.check.inputs[0]).toEqual({ id: `${C}_input_1`, contract: { standard_variable_uri: null, format: 'cbc-mf6' } })
  })

  it('refuses a flow input that names neither a variable nor a format', () => {
    const body = { ...BODY(), inputs: [{ key: 'blank', label: 'Blank', standard_variable: '' }] }
    expect(() => planRegistration(body as any)).toThrow('needs a standard_variable or a format')
  })

  it.each([
    [{ ...BODY(), steps: [] }, 'at least one step'],
    [{ ...BODY(), configuration: {} }, 'configuration.label'],
    [{ ...BODY(), software: {} }, 'software.label'],
    [{ ...BODY(), inputs: [{ key: 'a b', label: 'x', standard_variable: 'sv' }] }, 'unique plain name'],
    [{ ...BODY(), inputs: [BODY().inputs[0], BODY().inputs[0]] }, 'unique plain name'],
    [{ ...BODY(), steps: [{ position: 1, wires: [{ to: { input: 0 }, from: { flow_input: 'nope' } }] }] }, 'no flow input is named'],
    [{ ...BODY(), steps: new Array(25).fill({ position: 1 }) }, 'at most 24'],
    [{ ...BODY(), outputs: 'nope' }, 'outputs must be a list'],
  ])('refuses a request that is not in the expected form', (body, message) => {
    expect(() => planRegistration(body as any)).toThrow(FlowError)
    expect(() => planRegistration(body as any)).toThrow(message)
  })
})

describe('the catalog rows for a flow', () => {
  const rows = () => buildRows(BODY(), planRegistration(BODY()), PIECES, 'alice')

  it('gives the configuration to the caller, with inputs numbered from 1', () => {
    const { configuration } = rows()
    expect(configuration.owner_username).toBe('alice')
    expect(configuration.inputs.data.map((i: any) => [i.input.data.position, i.is_optional])).toEqual([[1, false], [2, true]])
    expect(configuration.inputs.data[0].input.data.presentations.data[0].presentation.data.has_standard_variable).toBe('sv:text')
  })

  it('makes one setting per name, with the flow default over the piece default', () => {
    const parameters = rows().configuration.parameters.data.map((p: any) => p.parameter.data)
    expect(parameters.map((p: any) => [p.label, p.has_data_type, p.has_default_value, p.position])).toEqual([
      ['start', 'string', '2024-01-01', 1],
      ['top_n', 'integer', '25', 2],
    ])
  })

  it('mirrors the pieces description of a setting and the authors fixed value onto the row', () => {
    const body = {
      ...BODY(),
      settings: { top_n: { visibility: 'advanced', fixed: true }, start: { visibility: 'hidden' } },
    }
    const pieces = {
      ...PIECES,
      'p:score': {
        ...PIECES['p:score'],
        setting_details: {
          top_n: { type: 'integer', default: 10, minimum: 1, maximum: 50, choices: [{ value: 5 }, { value: 'a"b' }] },
          start: {},
        },
      },
    }
    const built = buildRows(body, planRegistration(body), pieces, 'alice')
    const [start, top] = built.configuration.parameters.data.map((p: any) => p.parameter.data)
    expect([top.has_fixed_value, top.has_default_value]).toEqual(['25', '25'])
    expect([top.has_minimum_accepted_value, top.has_maximum_accepted_value]).toEqual(['1', '50'])
    expect(top.has_accepted_values).toBe('{"5","a\\"b"}')
    expect([start.has_fixed_value, start.has_accepted_values, start.has_minimum_accepted_value]).toEqual([null, null, null])
    expect(built.flow.settings_json).toEqual(body.settings)
  })

  it('writes an empty settings object and no fixed value when the author chose nothing', () => {
    const built = rows()
    expect(built.flow.settings_json).toEqual({})
    expect(built.configuration.parameters.data.every((p: any) => p.parameter.data.has_fixed_value === null)).toBe(true)
  })

  it('sends the authors settings to the adapter check', () => {
    const body = { ...BODY(), settings: { top_n: { visibility: 'hidden' } } }
    expect(planRegistration(body).check.settings).toEqual({ top_n: { visibility: 'hidden' } })
    expect(planRegistration(BODY()).check.settings).toEqual({})
  })

  it.each([
    [{ top_n: { visibility: 'secret' } }],
    [{ top_n: { fixed: 'yes' } }],
    [{ top_n: { colour: 1 } }],
    [{ top_n: 'hidden' }],
  ])('refuses settings that are not a visibility and a fixed flag', (settings) => {
    expect(() => planRegistration({ ...BODY(), settings } as any)).toThrow(FlowError)
  })

  it('mirrors the pieces default into the fixed value when the author gave none', () => {
    const body = { ...BODY(), settings: { start: { fixed: true } } }
    const built = buildRows(body, planRegistration(body), PIECES, 'alice')
    const [start] = built.configuration.parameters.data.map((p: any) => p.parameter.data)
    expect(start.label).toBe('start')
    expect([start.has_fixed_value, start.has_default_value]).toEqual(['2024-01-01', '2024-01-01'])
  })

  it('tells the check which settings the thread fills in', () => {
    expect(planRegistration(BODY()).check.thread_settings).toEqual(['start'])
    expect(planRegistration({ ...BODY(), thread_bindings: {} }).check.thread_settings).toEqual([])
  })

  it('writes a Postgres text array literal', () => {
    expect(toPgTextArray(['a', 'b c'])).toBe('{"a","b c"}')
    expect(toPgTextArray(['a', '', '  '])).toBe('{"a"}')
  })

  it('describes a data output from the piece and passes a value output through', () => {
    const { configuration, flow } = rows()
    const output = configuration.outputs.data[0].output.data
    expect([output.label, output.has_format, output.position]).toEqual(['Term counts', 'csv', 1])
    expect(output.presentations.data[0].presentation.data.has_standard_variable).toBe('sv:counts')
    expect(flow.outputs_json).toEqual([{ step: 2, output: 0, output_id: `${C}_output_1` }, { step: 2, value: 'job_uuid' }])
  })

  it('binds the thread region and dates to catalog ids', () => {
    expect(rows().flow.thread_bindings_json).toEqual({
      region: { input: `${C}_input_1` },
      start_date: { parameter: `${C}_setting_start` },
    })
    const bad = { ...BODY(), thread_bindings: { region: { setting: 'nope' } } }
    expect(() => buildRows(bad, planRegistration(bad), PIECES, 'alice')).toThrow('thread_bindings.region')
  })

  it('stores the inputs that take a collection as input ids', () => {
    const body = { ...BODY(), thread_bindings: { region: { input: 'corpus' }, collections: ['corpus'] } }
    const stored = buildRows(body, planRegistration(body), PIECES, 'alice').flow.thread_bindings_json
    expect(stored).toEqual({ region: { input: `${C}_input_1` }, collections: [`${C}_input_1`] })
  })

  it('refuses a collection marker that is unknown, repeated or not a list of keys', () => {
    for (const collections of [['nope'], ['corpus', 'corpus'], [1], 'corpus']) {
      const bad = { ...BODY(), thread_bindings: { collections } }
      expect(() => buildRows(bad, planRegistration(bad), PIECES, 'alice')).toThrow('thread_bindings.collections')
    }
  })

  it('stores the limits of a collection input by input id, beside the marker', () => {
    const body = {
      ...BODY(),
      thread_bindings: {
        region: { input: 'corpus' }, collections: ['corpus'],
        collection_limits: { corpus: { max_bytes: 15032385536, resource_seconds: 7200 } },
      },
    }
    const stored = buildRows(body, planRegistration(body), PIECES, 'alice').flow.thread_bindings_json
    expect(stored).toEqual({
      region: { input: `${C}_input_1` }, collections: [`${C}_input_1`],
      collection_limits: { [`${C}_input_1`]: { max_bytes: 15032385536, resource_seconds: 7200 } },
    })
  })

  it('does not take collection_limits for a thread role', () => {
    const body = {
      ...BODY(),
      thread_bindings: { collections: ['corpus'], collection_limits: { corpus: { max_bytes: 1 } } },
    }
    expect(() => buildRows(body, planRegistration(body), PIECES, 'alice')).not.toThrow()
  })

  it('refuses limits for an input that is not a collection, or that are not whole numbers above 0', () => {
    const cases: unknown[] = [
      { corpus: { max_bytes: 1 } },                      // not listed in collections (below: no marker)
      { nope: { max_bytes: 1 } },
      { corpus: { max_bytes: 0 } },
      { corpus: { max_bytes: 1.5 } },
      { corpus: { max_bytes: '9' } },
      { corpus: { files: 3 } },
      { corpus: {} },
      { corpus: 5 },
      [],
    ]
    for (const [index, limits] of cases.entries()) {
      const marked = index === 0 ? [] : ['corpus']
      const bad = { ...BODY(), thread_bindings: { collections: marked, collection_limits: limits } }
      expect(() => buildRows(bad, planRegistration(bad), PIECES, 'alice')).toThrow('thread_bindings.collection_limits')
    }
  })

  it('stores each step with its links as the adapter checked them', () => {
    const step = rows().flow.steps.data[1]
    expect(step).toEqual({
      position: 2, etl_process_id: 'p:score', settings_json: { top_n: 25 }, pause_after: false,
      wires_json: [{ to: { input: 0 }, from: { step: 1, output: 0 } }, { to: { input: 1 }, from: { flow_input: `${C}_input_2` } }],
    })
  })
})

describe('one mutation, whatever already exists', () => {
  it('adds the retirement of the replaced configuration only when asked', () => {
    expect(registrationMutation(true, true)).not.toContain('$old')
    expect(registrationMutation(true, true, true)).toContain('update_modelcatalog_configuration_by_pk')
  })

  it('creates the family, the version or only the configuration', () => {
    expect(registrationMutation(false, false)).toContain('insert_modelcatalog_software_one(object: $parent)')
    expect(registrationMutation(true, false)).toContain('insert_modelcatalog_software_version_one(object: $parent)')
    expect(registrationMutation(true, true)).toContain('insert_modelcatalog_configuration_one(object: $parent)')
    for (const mutation of [registrationMutation(false, false), registrationMutation(true, true)]) {
      // The flow row and its steps go in the same request as the model rows.
      expect(mutation).toContain('insert_modelcatalog_configuration_flow_one(object: $flow)')
      expect(mutation.match(/mutation /g)).toHaveLength(1)
    }
  })
})

describe('POST /flows', () => {
  it('checks with the adapter as the caller, then writes everything in one request', async () => {
    const fetchMock = adapterAnswers({ ok: true, problems: [], pieces: PIECES })
    const reply = makeReply()
    await custom_flows_post(makeReq(BODY()), reply)

    expect(reply._status).toBe(201)
    expect(reply._body.configuration_id).toBe(C)
    expect(reply._body.inputs).toEqual({ corpus: `${C}_input_1`, lexicon: `${C}_input_2` })
    const [url, request] = fetchMock.mock.calls[0]
    expect(url).toBe('https://adapter.example/flows/check')
    expect(request.headers.Authorization).toBe(ALICE)
    expect(mockMutate).toHaveBeenCalledOnce()
    const { variables } = mockMutate.mock.calls[0][0]
    expect(variables.parent.versions.data[0].configurations.data[0].id).toBe(C)
    expect(variables.flow.configuration_id).toBe(C)
  })

  it('adds to an existing family and version without recreating them', async () => {
    adapterAnswers({ ok: true, problems: [], pieces: PIECES })
    const body = { ...BODY(), software: { id: 'sw' }, version: { id: 'ver' } }
    mockQuery.mockResolvedValue({ data: {
      modelcatalog_software_by_pk: { id: 'https://w3id.org/okn/i/mint/sw' },
      modelcatalog_software_version_by_pk: { id: 'https://w3id.org/okn/i/mint/ver', software_id: 'https://w3id.org/okn/i/mint/sw' },
    } })
    const reply = makeReply()
    await custom_flows_post(makeReq(body), reply)
    expect(reply._status).toBe(201)
    const { variables } = mockMutate.mock.calls[0][0]
    expect(variables.parent.software_version_id).toBe('https://w3id.org/okn/i/mint/ver')
    expect(variables.parent.versions).toBeUndefined()
  })

  it('writes nothing when the adapter says the flow does not fit', async () => {
    adapterAnswers({ ok: false, problems: [{ code: 'FLOW_WIRE_DOES_NOT_FIT', step: 2, wire: 0 }] })
    const reply = makeReply()
    await custom_flows_post(makeReq(BODY()), reply)
    expect(reply._status).toBe(422)
    expect(reply._body.code).toBe('FLOW_DOES_NOT_CHECK_OUT')
    expect(reply._body.problems).toEqual([{ code: 'FLOW_WIRE_DOES_NOT_FIT', step: 2, wire: 0 }])
    expect(mockMutate).not.toHaveBeenCalled()
  })

  it.each([
    ['', 401], ['Bearer not-a-jwt', 401], [bearer({ sub: 'x' }), 401],
  ])('needs a signed-in caller', async (authorization, status) => {
    const fetchMock = adapterAnswers({ ok: true })
    const reply = makeReply()
    await custom_flows_post(makeReq(BODY(), authorization as any), reply)
    expect(reply._status).toBe(status)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('says so when no adapter is configured, or it cannot be reached', async () => {
    delete process.env.SVO_ADAPTER_API_URL
    let reply = makeReply()
    await custom_flows_post(makeReq(BODY()), reply)
    expect([reply._status, reply._body.code]).toEqual([503, 'FLOWS_NOT_CONFIGURED'])

    process.env.SVO_ADAPTER_API_URL = 'https://adapter.example'
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('down')))
    reply = makeReply()
    await custom_flows_post(makeReq(BODY()), reply)
    expect([reply._status, reply._body.code]).toEqual([502, 'FLOW_CHECK_UNAVAILABLE'])
    expect(mockMutate).not.toHaveBeenCalled()
  })

  it.each([
    ['check constraint of an insert/update permission has failed', 403, 'FLOW_NOT_PERMITTED'],
    ['Uniqueness violation. duplicate key value violates unique constraint', 409, 'FLOW_EXISTS'],
    ['Foreign key violation. insert or update violates foreign key', 400, 'FLOW_REQUEST_INVALID'],
    ['connection reset', 502, 'FLOW_WRITE_FAILED'],
  ])('reports a refused write as what it is', async (message, status, code) => {
    adapterAnswers({ ok: true, problems: [], pieces: PIECES })
    mockMutate.mockRejectedValue(new Error(message))
    const reply = makeReply()
    await custom_flows_post(makeReq(BODY()), reply)
    expect([reply._status, reply._body.code]).toEqual([status, code])
  })

  it('refuses a version that belongs to another software', async () => {
    adapterAnswers({ ok: true, problems: [], pieces: PIECES })
    mockQuery.mockResolvedValue({ data: {
      modelcatalog_software_by_pk: { id: 'x' },
      modelcatalog_software_version_by_pk: { id: 'v', software_id: 'someone-elses' },
    } })
    const reply = makeReply()
    await custom_flows_post(makeReq({ ...BODY(), software: { id: 'sw' }, version: { id: 'ver' } }), reply)
    expect(reply._status).toBe(400)
    expect(mockMutate).not.toHaveBeenCalled()
  })
})

describe('POST /flows with replaces', () => {
  const OLD = 'https://w3id.org/okn/i/mint/dictionary_v1'
  const SOFTWARE = 'https://w3id.org/okn/i/mint/sw'
  const oldRow = (over: Record<string, unknown> = {}) => ({
    id: OLD, owner_username: 'alice', replaced_by: null,
    software_version: { software_id: SOFTWARE }, parent_configuration: null, ...over,
  })
  const body = () => ({ ...BODY(), software: { id: 'sw' }, version: { id: 'ver' }, replaces: 'dictionary_v1' })
  function catalogHas(old: unknown) {
    mockQuery.mockImplementation(async ({ variables }: any) => ({
      data: variables.id !== undefined
        ? { modelcatalog_configuration_by_pk: old }
        : {
            modelcatalog_software_by_pk: { id: SOFTWARE },
            modelcatalog_software_version_by_pk: { id: 'https://w3id.org/okn/i/mint/ver', software_id: SOFTWARE },
          },
    }))
  }

  it('retires and links the old configuration in the same mutation', async () => {
    adapterAnswers({ ok: true, problems: [], pieces: PIECES })
    catalogHas(oldRow())
    mockMutate.mockResolvedValueOnce({ data: { update_modelcatalog_configuration_by_pk: { id: OLD } } })
    const reply = makeReply()
    await custom_flows_post(makeReq(body()), reply)
    expect(reply._status).toBe(201)
    expect(reply._body.replaces_retired).toBe(true)
    expect(reply._body.warning).toBeUndefined()
    expect(mockMutate).toHaveBeenCalledOnce()
    const { mutation, variables } = mockMutate.mock.calls[0][0]
    expect(mutation).toContain('update_modelcatalog_configuration_by_pk(pk_columns: {id: $old}, _set: $retire)')
    expect(variables.old).toBe(OLD)
    expect(variables.retire).toEqual({ valid_until: yesterdayUtc(), replaced_by: C })
    expect(reply._body.replaces).toBe(OLD)
  })

  it('says so when Hasura hid the old configuration from the update', async () => {
    adapterAnswers({ ok: true, problems: [], pieces: PIECES })
    catalogHas(oldRow())
    mockMutate.mockResolvedValueOnce({ data: { update_modelcatalog_configuration_by_pk: null } })
    const reply = makeReply()
    await custom_flows_post(makeReq(body()), reply)
    expect(reply._status).toBe(201)
    expect(reply._body.replaces_retired).toBe(false)
    expect(reply._body.warning).toMatch(/not retired/)
  })

  it('reads a setup old row through its parent configuration', async () => {
    adapterAnswers({ ok: true, problems: [], pieces: PIECES })
    catalogHas(oldRow({ software_version: null, parent_configuration: { software_version: { software_id: SOFTWARE } } }))
    const reply = makeReply()
    await custom_flows_post(makeReq(body()), reply)
    expect(reply._status).toBe(201)
  })

  it.each([
    ['does not exist', null, 400, 'FLOW_REPLACES_NOT_FOUND'],
    ['is owned by someone else', oldRow({ owner_username: 'bob' }), 403, 'FLOW_REPLACES_NOT_OWNED'],
    ['has no owner', oldRow({ owner_username: null }), 403, 'FLOW_REPLACES_NOT_OWNED'],
    ['belongs to another software', oldRow({ software_version: { software_id: 'other' } }), 400, 'FLOW_REPLACES_OTHER_SOFTWARE'],
    ['is already replaced', oldRow({ replaced_by: 'x' }), 400, 'FLOW_REPLACES_ALREADY_REPLACED'],
  ])('writes nothing when the replaced configuration %s', async (_why, old, status, code) => {
    const fetchMock = adapterAnswers({ ok: true, problems: [], pieces: PIECES })
    catalogHas(old)
    const reply = makeReply()
    await custom_flows_post(makeReq(body()), reply)
    expect([reply._status, reply._body.code]).toEqual([status, code])
    expect(mockMutate).not.toHaveBeenCalled()
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('refuses a flow that replaces itself', async () => {
    adapterAnswers({ ok: true, problems: [], pieces: PIECES })
    catalogHas(oldRow())
    const reply = makeReply()
    await custom_flows_post(makeReq({ ...body(), replaces: C }), reply)
    expect(reply._status).toBe(400)
    expect(mockMutate).not.toHaveBeenCalled()
  })

  it('does not touch another configuration when replaces is absent', async () => {
    adapterAnswers({ ok: true, problems: [], pieces: PIECES })
    const reply = makeReply()
    await custom_flows_post(makeReq(BODY()), reply)
    const { mutation, variables } = mockMutate.mock.calls[0][0]
    expect(mutation).not.toContain('update_modelcatalog_configuration_by_pk')
    expect(variables.old).toBeUndefined()
  })

  it('takes yesterday as a UTC date', () => {
    expect(yesterdayUtc(Date.UTC(2026, 11, 10, 0, 30))).toBe('2026-12-09')
    expect(yesterdayUtc(Date.UTC(2026, 0, 1, 23, 59))).toBe('2025-12-31')
  })
})

describe('the username in a token', () => {
  it('is read from the Tapis claim', () => {
    expect(usernameFromBearer(ALICE)).toBe('alice')
    expect(usernameFromBearer(undefined)).toBeUndefined()
    expect(usernameFromBearer('Bearer a.b.c')).toBeUndefined()
    expect(usernameFromBearer(bearer({ 'tapis/username': '' }))).toBeUndefined()
  })
})

describe('a pause for the person to edit a file', () => {
  const EDITABLE = { file: 'lexicon_draft.json', check: 'lexicon', key: 'lexicon_uri' }
  const paused = (over: Record<string, unknown> = {}) => ({
    ...BODY(),
    steps: [
      { ...BODY().steps[0], pause_after: true },
      BODY().steps[1],
    ],
    outputs: [{ step: 1, output: 0, label: 'Draft lexicon', editable: EDITABLE }, { step: 2, output: 0, label: 'Counts' }],
    ...over,
  })

  it('is accepted when the paused step has one editable file output, and the file is stored with the flow', () => {
    const body = paused()
    const plan = planRegistration(body)
    expect(plan.check.steps[0].pause_after).toBe(true)
    expect(plan.check.outputs[0]).toEqual({ step: 1, output: 0, editable: EDITABLE })
    const rows = buildRows(body, plan, PIECES, 'alice')
    expect(rows.flow.outputs_json[0]).toEqual({ step: 1, output: 0, editable: EDITABLE, output_id: `${C}_output_1` })
    expect(rows.flow.steps.data[0].pause_after).toBe(true)
  })

  it('takes a file name alone', () => {
    expect(() => planRegistration(paused({ outputs: [{ step: 1, output: 0, label: 'x', editable: { file: 'a.json' } }] })))
      .not.toThrow()
  })

  const refused = (body: unknown) => {
    try {
      planRegistration(body as any)
    } catch (error: any) {
      expect(error).toBeInstanceOf(FlowError)
      expect([error.status, error.code]).toEqual([422, 'FLOW_DOES_NOT_CHECK_OUT'])
      return error.details.problems.map((p: any) => p.message).join(' | ')
    }
    throw new Error('was accepted')
  }

  it('is refused with no editable output on the paused step', () => {
    expect(refused(paused({ outputs: [{ step: 2, output: 0, label: 'Counts' }] }))).toContain('exactly one file output marked editable')
  })

  it('is refused when the editable output is on another step, or there are two', () => {
    expect(refused(paused({ outputs: [{ step: 2, output: 0, label: 'x', editable: EDITABLE }] }))).toContain('exactly one')
    expect(refused(paused({ outputs: [
      { step: 1, output: 0, label: 'a', editable: EDITABLE }, { step: 1, output: 1, label: 'b', editable: EDITABLE }] }))).toContain('exactly one')
  })

  it('is refused when the editable output is a value, not a file', () => {
    expect(refused(paused({ outputs: [{ step: 1, value: 'draft', editable: EDITABLE }] }))).toContain('exactly one')
  })

  it('is refused when more than one step pauses', () => {
    const body = paused()
    body.steps[1] = { ...body.steps[1], pause_after: true } as any
    expect(refused(body)).toContain('pause only once')
  })

  it('is refused when an output is editable and nothing pauses', () => {
    expect(refused({ ...BODY(), outputs: [{ step: 1, output: 0, label: 'x', editable: EDITABLE }] })).toContain('no step pauses')
  })

  it.each([
    [{ file: '' }], [{ file: 'a/b.json' }], [{ file: '..\\a' }], [{ file: '.hidden' }], [{ file: 'x'.repeat(201) }],
    [{ file: 'a.json', check: 'yaml' }], [{ file: 'a.json', key: 'Bad Key' }], [{ file: 'a.json', other: 1 }], [null], ['a.json'],
  ])('is refused when editable is malformed: %j', (editable) => {
    expect(refused(paused({ outputs: [{ step: 1, output: 0, label: 'x', editable }, { step: 2, output: 0, label: 'y' }] }))).toBeTruthy()
  })

  it('is refused by POST /flows before the adapter is asked or anything is written', async () => {
    const fetchMock = adapterAnswers({ ok: true, problems: [], pieces: PIECES })
    const reply = makeReply()
    await custom_flows_post(makeReq(paused({ outputs: [{ step: 2, output: 0, label: 'Counts' }] })), reply)
    expect(reply._status).toBe(422)
    expect(reply._body.problems[0].code).toBe('FLOW_PAUSE')
    expect(fetchMock).not.toHaveBeenCalled()
    expect(mockMutate).not.toHaveBeenCalled()
  })

  it('is registered by POST /flows when it is sound', async () => {
    adapterAnswers({ ok: true, problems: [], pieces: PIECES })
    const reply = makeReply()
    await custom_flows_post(makeReq(paused()), reply)
    expect(reply._status).toBe(201)
    const { variables } = mockMutate.mock.calls[0][0]
    expect(variables.flow.outputs_json[0].editable).toEqual(EDITABLE)
  })
})

describe('the service secret', () => {
  it('goes to the adapter with the flow check when one is set, and not otherwise', async () => {
    process.env.SVO_ADAPTER_INTERNAL_SERVICE_SECRET = 'service-only'
    let fetchMock = adapterAnswers({ ok: true, problems: [], pieces: PIECES })
    await custom_flows_post(makeReq(BODY()), makeReply())
    expect(fetchMock.mock.calls[0][1].headers['X-Front-Door-Secret']).toBe('service-only')
    expect(fetchMock.mock.calls[0][1].headers).not.toHaveProperty('X-Ensemble-Manager-Secret')
    expect(fetchMock.mock.calls[0][1].headers.Authorization).toBe(ALICE)

    delete process.env.SVO_ADAPTER_INTERNAL_SERVICE_SECRET
    fetchMock = adapterAnswers({ ok: true, problems: [], pieces: PIECES })
    await custom_flows_post(makeReq(BODY()), makeReply())
    expect(fetchMock.mock.calls[0][1].headers).not.toHaveProperty('X-Front-Door-Secret')
  })
})

describe('GET /flows/{id}/availability', () => {
  const makeAvailabilityReq = (id: string, authorization: string | undefined = ALICE) =>
    ({ params: { id }, headers: { authorization }, log: { error: vi.fn() } })

  it('asks the adapter as the caller, with the secret, for the full flow id', async () => {
    process.env.SVO_ADAPTER_INTERNAL_SERVICE_SECRET = 'service-only'
    const answer = { flow_id: C, steps: [{ position: 1, runnable: true }] }
    const fetchMock = adapterAnswers(answer)
    const reply = makeReply()
    await custom_flows_id_availability_get(makeAvailabilityReq('dictionary'), reply)

    expect(reply._status).toBe(200)
    expect(reply._body).toEqual(answer)
    const [url, request] = fetchMock.mock.calls[0]
    expect(url).toBe(`https://adapter.example/flows/${encodeURIComponent(C)}/availability`)
    expect(request.headers.Authorization).toBe(ALICE)
    expect(request.headers['X-Front-Door-Secret']).toBe('service-only')
    expect(request.headers).not.toHaveProperty('X-Ensemble-Manager-Secret')
  })

  it.each([['', 401], ['Bearer not-a-jwt', 401]])('needs a signed-in caller', async (authorization, status) => {
    const fetchMock = adapterAnswers({})
    const reply = makeReply()
    await custom_flows_id_availability_get(makeAvailabilityReq('dictionary', authorization as any), reply)
    expect(reply._status).toBe(status)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('passes on a flow that does not exist, and the adapter refusing the token', async () => {
    adapterAnswers({ detail: { code: 'FLOW_NOT_FOUND', flow_id: C } }, 422)
    let reply = makeReply()
    await custom_flows_id_availability_get(makeAvailabilityReq('dictionary'), reply)
    expect([reply._status, reply._body.code]).toEqual([422, 'FLOW_NOT_FOUND'])

    adapterAnswers({}, 401)
    reply = makeReply()
    await custom_flows_id_availability_get(makeAvailabilityReq('dictionary'), reply)
    expect([reply._status, reply._body.code]).toEqual([401, 'TAPIS_AUTH_REQUIRED'])
  })

  it('says so when no adapter is configured, or it cannot be reached', async () => {
    delete process.env.SVO_ADAPTER_API_URL
    let reply = makeReply()
    await custom_flows_id_availability_get(makeAvailabilityReq('dictionary'), reply)
    expect([reply._status, reply._body.code]).toEqual([503, 'FLOWS_NOT_CONFIGURED'])

    process.env.SVO_ADAPTER_API_URL = 'https://adapter.example'
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('down')))
    reply = makeReply()
    await custom_flows_id_availability_get(makeAvailabilityReq('dictionary'), reply)
    expect([reply._status, reply._body.code]).toEqual([502, 'FLOW_AVAILABILITY_UNAVAILABLE'])
  })
})

describe('GET /flows/{id}/settings', () => {
  const makeSettingsReq = (id: string, authorization: string | undefined = ALICE) =>
    ({ params: { id }, headers: { authorization }, log: { error: vi.fn() } })

  it('asks the adapter for the flow settings as the caller', async () => {
    const answer = { flow_id: C, settings: [{ name: 'match_mode', visibility: 'shown' }], thread_bound: [] }
    const fetchMock = adapterAnswers(answer)
    const reply = makeReply()
    await custom_flows_id_settings_get(makeSettingsReq('dictionary'), reply)
    expect([reply._status, reply._body]).toEqual([200, answer])
    const [url, request] = fetchMock.mock.calls[0]
    expect(url).toBe(`https://adapter.example/flows/${encodeURIComponent(C)}/settings`)
    expect(request.headers.Authorization).toBe(ALICE)
  })

  it('needs a signed-in caller, passes on a missing flow, and names its own unavailable code', async () => {
    let fetchMock = adapterAnswers({})
    let reply = makeReply()
    await custom_flows_id_settings_get(makeSettingsReq('dictionary', ''), reply)
    expect(reply._status).toBe(401)
    expect(fetchMock).not.toHaveBeenCalled()

    adapterAnswers({ detail: { code: 'FLOW_NOT_FOUND' } }, 422)
    reply = makeReply()
    await custom_flows_id_settings_get(makeSettingsReq('dictionary'), reply)
    expect([reply._status, reply._body.code]).toEqual([422, 'FLOW_NOT_FOUND'])

    fetchMock = adapterAnswers({}, 500)
    reply = makeReply()
    await custom_flows_id_settings_get(makeSettingsReq('dictionary'), reply)
    expect([reply._status, reply._body.code]).toEqual([502, 'FLOW_SETTINGS_UNAVAILABLE'])
  })
})

describe('the startup warning for a missing service secret', () => {
  it('warns once, naming the setting and no value, only when an adapter is set without it', () => {
    const log = { warn: vi.fn() }
    process.env.SVO_ADAPTER_API_URL = 'https://adapter.example'
    expect(warnIfAdapterSecretMissing(log)).toBe(true)
    expect(log.warn).toHaveBeenCalledOnce()
    expect(log.warn.mock.calls[0][0]).toContain('SVO_ADAPTER_INTERNAL_SERVICE_SECRET')

    process.env.SVO_ADAPTER_INTERNAL_SERVICE_SECRET = 'service-only'
    expect(warnIfAdapterSecretMissing(log)).toBe(false)
    expect(log.warn.mock.calls.flat().join(' ')).not.toContain('service-only')

    delete process.env.SVO_ADAPTER_INTERNAL_SERVICE_SECRET
    delete process.env.SVO_ADAPTER_API_URL
    expect(warnIfAdapterSecretMissing(log)).toBe(false)
    expect(log.warn).toHaveBeenCalledOnce()
  })
})
