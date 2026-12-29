/**
 * POST /flows: register a flow of ETL pieces as a model.
 *
 * A flow is stored as a Software > Version > Configuration like any model, plus a
 * row that marks the configuration as a flow and one row per step. The SVO adapter
 * owns the rules for whether a graph of pieces fits together, so this handler asks
 * it, with the caller's token, before writing anything. Every write is made with the
 * caller's token, so the catalog's ownership rules apply, and in one mutation, so a
 * refused registration leaves nothing behind. A flow may name the configuration it
 * replaces; that one is retired and linked to the new one in the same mutation.
 */
import { randomUUID } from 'node:crypto'
import { readClient, getWriteClient, gql } from './hasura/client.js'

type Json = Record<string, any>

const ID_PREFIX = 'https://w3id.org/okn/i/mint/'
const MODEL_TYPE = 'https://w3id.org/okn/o/sdm#Model'
const MAX_STEPS = 24
const MAX_ITEMS = 64

export class FlowError extends Error {
  constructor(
    public status: number,
    public code: string,
    message: string,
    public details: Json = {},
  ) {
    super(message)
  }
}

function text(value: unknown, field: string, max = 500, required = true): string | undefined {
  if (value === undefined || value === null || value === '') {
    if (required) throw new FlowError(400, 'FLOW_REQUEST_INVALID', `${field} is required`)
    return undefined
  }
  if (typeof value !== 'string' || value.length > max) {
    throw new FlowError(400, 'FLOW_REQUEST_INVALID', `${field} must be text of at most ${max} characters`)
  }
  return value
}

function list(value: unknown, field: string, max: number): any[] {
  if (value === undefined || value === null) return []
  if (!Array.isArray(value) || value.length > max) {
    throw new FlowError(400, 'FLOW_REQUEST_INVALID', `${field} must be a list of at most ${max} items`)
  }
  return value
}

function object(value: unknown, field: string): Json {
  if (value === undefined || value === null) return {}
  if (typeof value !== 'object' || Array.isArray(value)) {
    throw new FlowError(400, 'FLOW_REQUEST_INVALID', `${field} must be an object`)
  }
  return value as Json
}

function fullId(value: unknown, field: string): string | undefined {
  const id = text(value, field, 500, false)
  if (!id) return undefined
  return id.startsWith('http://') || id.startsWith('https://') ? id : `${ID_PREFIX}${id}`
}

/** The Tapis username in a bearer token. Not verified here: the catalog checks the
 *  token itself and refuses a write whose owner is not the caller. */
export function usernameFromBearer(authorization: string | undefined): string | undefined {
  const token = (authorization || '').replace(/^Bearer\s+/i, '')
  const payload = token.split('.')[1]
  if (!payload) return undefined
  try {
    const claims = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'))
    const username = claims['tapis/username']
    return typeof username === 'string' && username ? username : undefined
  } catch {
    return undefined
  }
}

const EDIT_CHECKS = ['json', 'lexicon']
const EDIT_KEY = /^[a-z][a-z0-9_]{0,63}$/
const MAX_FILE_NAME = 200

/** Why an output's `editable` is malformed, or undefined. It names the file the
 *  person edits, and may name a check the edited file must pass and the key of the
 *  step's summary that holds the file's address. The adapter holds the same rule. */
function editableProblem(spec: unknown): string | undefined {
  if (!spec || typeof spec !== 'object' || Array.isArray(spec)
      || Object.keys(spec).some((key) => !['file', 'check', 'key'].includes(key))) {
    return 'editable is an object with a file, and optionally a check and a key'
  }
  const { file, check, key } = spec as Json
  if (typeof file !== 'string' || !file || /[/\\]/.test(file) || file.startsWith('.') || file.length > MAX_FILE_NAME) {
    return 'editable.file must be a plain file name'
  }
  if (check !== undefined && check !== null && check !== '' && !EDIT_CHECKS.includes(check)) {
    return `editable.check must be one of ${EDIT_CHECKS.join(', ')}`
  }
  if (key !== undefined && key !== null && !(typeof key === 'string' && EDIT_KEY.test(key))) {
    return 'editable.key must be a lower-case name such as lexicon_uri'
  }
  return undefined
}

/**
 * A flow may stop after a step for the person to edit one of its files. The step
 * that pauses must say which file: exactly one of its outputs, a file output, is
 * marked `editable`, and nothing else is. One pause per flow in this first cut.
 * Refused here so that a pause nobody could resume is never written; the adapter
 * also checks that a later step reads the file.
 */
export function checkPause(steps: Json[], outputs: Json[]): void {
  const problems: Json[] = []
  const refuse = (message: string, step?: number) =>
    problems.push({ code: 'FLOW_PAUSE', message, ...(step === undefined ? {} : { step }) })
  const paused = steps.filter((step) => step.pause_after === true)
  const editable = outputs.filter((output) => output && typeof output === 'object' && 'editable' in output)
  for (const output of editable) {
    const why = editableProblem(output.editable)
    if (why) refuse(why, output.step)
  }
  if (paused.length === 0) {
    if (editable.length) refuse('an output is marked editable but no step pauses')
  } else if (paused.length > 1) {
    refuse('a flow may pause only once', paused[1].position)
  } else {
    const here = editable.filter((output) => output.step === paused[0].position && 'output' in output)
    if (here.length !== 1 || editable.length !== 1) {
      refuse('a paused step needs exactly one file output marked editable, naming the file to edit; '
        + 'no other output may be editable', paused[0].position)
    }
  }
  if (problems.length) {
    throw new FlowError(422, 'FLOW_DOES_NOT_CHECK_OUT', 'the flow does not fit its pieces', { problems })
  }
}

const VISIBILITIES = ['shown', 'advanced', 'hidden']

/** A Postgres text-array literal: Hasura reads a `text[]` column from one, not from a list. */
export function toPgTextArray(values: string[]): string {
  return `{${values.filter((value) => value.trim() !== '').map((value) => `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`).join(',')}}`
}

/** The flow's own choices about each setting, `{name: {visibility, fixed}}`. The
 *  adapter's check holds the full rule; this keeps what is written well formed. */
function settingRules(value: unknown): Json {
  const rules = object(value, 'settings')
  for (const [name, rule] of Object.entries(rules)) {
    const { visibility, fixed, ...rest } = object(rule, `settings.${name}`)
    if (Object.keys(rest).length
        || (visibility !== undefined && !VISIBILITIES.includes(visibility))
        || (fixed !== undefined && typeof fixed !== 'boolean')) {
      throw new FlowError(400, 'FLOW_REQUEST_INVALID',
        `settings.${name} is a visibility (${VISIBILITIES.join(', ')}) and whether it is fixed`)
    }
  }
  return rules
}

export interface FlowRegistration {
  softwareId: string
  versionId: string
  configurationId: string
  inputIds: Record<string, string>
  check: Json
}

/**
 * Turn a registration request into what the adapter checks. Flow inputs are named
 * by a short key in the request; in the catalog and in the check they are dataset
 * specification ids.
 */
export function planRegistration(body: Json): FlowRegistration {
  const software = object(body.software, 'software')
  const version = object(body.version, 'version')
  const configuration = object(body.configuration, 'configuration')
  text(software.label, 'software.label', 300, !software.id)
  text(version.label, 'version.label', 300, !version.id)
  text(configuration.label, 'configuration.label', 300)

  const configurationId = fullId(configuration.id, 'configuration.id') ?? `${ID_PREFIX}${randomUUID()}`
  const inputs = list(body.inputs, 'inputs', MAX_ITEMS)
  const inputIds: Record<string, string> = {}
  inputs.forEach((input, index) => {
    const key = text(object(input, `inputs[${index}]`).key, `inputs[${index}].key`, 64)!
    if (!/^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(key) || key in inputIds) {
      throw new FlowError(400, 'FLOW_REQUEST_INVALID', `inputs[${index}].key must be a unique plain name`)
    }
    text(input.label, `inputs[${index}].label`, 300)
    // A format may stand alone: a piece can take, say, a budget file without naming a variable.
    if (!text(input.standard_variable, `inputs[${index}].standard_variable`, 500, false) &&
        !text(input.format, `inputs[${index}].format`, 500, false)) {
      throw new FlowError(400, 'FLOW_REQUEST_INVALID', `inputs[${index}] needs a standard_variable or a format`)
    }
    inputIds[key] = `${configurationId}_input_${index + 1}`
  })

  const steps = list(body.steps, 'steps', MAX_STEPS)
  if (steps.length === 0) throw new FlowError(400, 'FLOW_REQUEST_INVALID', 'steps: a flow needs at least one step')
  const checkedSteps = steps.map((step, index) => {
    const wires = list(object(step, `steps[${index}]`).wires, `steps[${index}].wires`, MAX_ITEMS).map((wire) => {
      const key = wire?.from?.flow_input
      if (key === undefined) return wire
      if (typeof key !== 'string' || !(key in inputIds)) {
        throw new FlowError(400, 'FLOW_REQUEST_INVALID', `steps[${index}]: no flow input is named ${String(key)}`)
      }
      return { ...wire, from: { flow_input: inputIds[key] } }
    })
    return {
      position: step.position,
      etl_process_id: step.etl_process_id ?? null,
      settings: object(step.settings, `steps[${index}].settings`),
      wires,
      pause_after: step.pause_after === true,
    }
  })

  const checkedOutputs = list(body.outputs, 'outputs', MAX_ITEMS).map((output) => {
    const { label, format, standard_variable, description, ...where } = object(output, 'outputs[]')
    return where
  })
  checkPause(checkedSteps, checkedOutputs)

  return {
    softwareId: fullId(software.id, 'software.id') ?? `${ID_PREFIX}${randomUUID()}`,
    versionId: fullId(version.id, 'version.id') ?? `${ID_PREFIX}${randomUUID()}`,
    configurationId,
    inputIds,
    check: {
      inputs: inputs.map((input) => ({
        id: inputIds[input.key],
        contract: { standard_variable_uri: input.standard_variable ?? null, format: input.format ?? null },
        // The adapter refuses an optional input that feeds a piece's input: a run may leave it empty.
        ...(input.optional === true ? { optional: true } : {}),
      })),
      steps: checkedSteps,
      outputs: checkedOutputs,
      settings: settingRules(body.settings),
      // The settings the thread fills in, so the check can refuse one that is also fixed or hidden.
      thread_settings: Object.values(object(body.thread_bindings, 'thread_bindings'))
        .flatMap((target) => (target && typeof target === 'object' && typeof (target as Json).setting === 'string'
          ? [(target as Json).setting as string] : [])),
    },
  }
}

/**
 * The catalog rows for a flow that checked out: the configuration with its inputs,
 * outputs and settings, and the flow row with its steps.
 */
export function buildRows(body: Json, plan: FlowRegistration, pieces: Json, username: string) {
  const configuration = object(body.configuration, 'configuration')
  const { configurationId, inputIds } = plan

  const inputs = list(body.inputs, 'inputs', MAX_ITEMS).map((input, index) => ({
    is_optional: input.optional === true,
    input: {
      data: {
        id: inputIds[input.key],
        label: input.label,
        description: input.description ?? null,
        has_format: input.format ?? null,
        // Numbered from 1: the Ensemble Manager reads 0 as "no position".
        position: index + 1,
        presentations: {
          data: [{
            presentation: {
              data: {
                id: `${inputIds[input.key]}_variable`,
                label: input.label,
                has_standard_variable: input.standard_variable ?? null,
              },
            },
          }],
        },
      },
    },
  }))

  // Settings are shared by name across a flow's steps. Each becomes one parameter:
  // the flow's default where a step gives one, the piece's own otherwise. The piece's
  // description of the setting (its choices and bounds) is copied onto the row, and a
  // setting the author fixed also gets its value as the row's fixed value.
  const rules: Json = plan.check.settings
  const settings = new Map<string, Json>()
  for (const step of plan.check.steps) {
    const piece = pieces[step.etl_process_id] ?? {}
    for (const name of (piece.settings ?? []) as string[]) {
      const details = (piece.setting_details ?? {})[name] ?? {}
      const current = settings.get(name) ?? { type: details.type ?? 'string', description: details.description ?? null }
      if (current.default === undefined && details.default !== undefined) current.default = details.default
      if (current.choices === undefined && Array.isArray(details.choices)) {
        current.choices = details.choices.map((choice: Json) => choice.value)
      }
      for (const bound of ['minimum', 'maximum']) {
        if (current[bound] === undefined && details[bound] !== undefined) current[bound] = details[bound]
      }
      if (name in step.settings) current.default = step.settings[name]
      settings.set(name, current)
    }
  }
  const asText = (value: unknown): string | null =>
    value === undefined || value === null ? null : typeof value === 'string' ? value : JSON.stringify(value)
  const parameterIds: Record<string, string> = {}
  const parameters = [...settings.keys()].sort().map((name, index) => {
    const setting = settings.get(name)!
    parameterIds[name] = `${configurationId}_setting_${name}`
    const choices = (setting.choices ?? []).map((value: unknown) => String(value))
    return {
      parameter: {
        data: {
          id: parameterIds[name],
          label: name,
          description: setting.description,
          has_data_type: String(setting.type),
          has_default_value: asText(setting.default),
          has_fixed_value: rules[name]?.fixed === true ? asText(setting.default) : null,
          has_accepted_values: choices.length ? toPgTextArray(choices) : null,
          has_minimum_accepted_value: asText(setting.minimum),
          has_maximum_accepted_value: asText(setting.maximum),
          position: index + 1,
        },
      },
    }
  })

  const outputsJson: Json[] = []
  const outputs: Json[] = []
  list(body.outputs, 'outputs', MAX_ITEMS).forEach((output, index) => {
    const { label, format, standard_variable, description, ...where } = object(output, `outputs[${index}]`)
    if (!('output' in where)) {
      outputsJson.push(where) // a value or a published record: no dataset to describe
      return
    }
    const id = `${configurationId}_output_${outputs.length + 1}`
    const contract = ((pieces[plan.check.steps.find((s: Json) => s.position === where.step)?.etl_process_id] ?? {})
      .output_contracts ?? {})[String(where.output)] ?? {}
    const variable = standard_variable ?? contract.standard_variable_uri
    outputs.push({
      output: {
        data: {
          id,
          label: text(label, `outputs[${index}].label`, 300),
          description: description ?? null,
          has_format: format ?? contract.format ?? null,
          position: outputs.length + 1,
          ...(variable
            ? { presentations: { data: [{ presentation: { data: { id: `${id}_variable`, label, has_standard_variable: variable } } }] } }
            : {}),
        },
      },
    })
    outputsJson.push({ ...where, output_id: id })
  })

  const bindings: Json = {}
  const { collections, collection_limits: collectionLimits, ...roles } = object(body.thread_bindings, 'thread_bindings')
  for (const [role, target] of Object.entries(roles)) {
    const to = object(target, `thread_bindings.${role}`)
    if (typeof to.input === 'string' && to.input in inputIds) bindings[role] = { input: inputIds[to.input] }
    else if (typeof to.setting === 'string' && to.setting in parameterIds) bindings[role] = { parameter: parameterIds[to.setting] }
    else {
      throw new FlowError(400, 'FLOW_REQUEST_INVALID',
        `thread_bindings.${role} must name a flow input by key or a setting of one of the pieces`)
    }
  }

  // Inputs that take a collection: every resource bound to one is a single input
  // of many files, so a thread makes one run instead of one per resource.
  if (collections !== undefined) {
    const keys = list(collections, 'thread_bindings.collections', MAX_ITEMS)
    const ids = keys.map((key) => {
      if (typeof key !== 'string' || !(key in inputIds)) {
        throw new FlowError(400, 'FLOW_REQUEST_INVALID',
          `thread_bindings.collections must name flow inputs by key: ${String(key)} is not one`)
      }
      return inputIds[key]
    })
    if (new Set(ids).size !== ids.length) {
      throw new FlowError(400, 'FLOW_REQUEST_INVALID', 'thread_bindings.collections names an input more than once')
    }
    bindings.collections = ids
  }

  // The author's limits for a collection input (the adapter holds them to its caps when a
  // flow is planned): { <input key>: { max_bytes, resource_seconds } }, stored by input id.
  if (collectionLimits !== undefined) {
    const marked = new Set((bindings.collections as string[] | undefined) ?? [])
    const limits: Json = {}
    for (const [key, entry] of Object.entries(object(collectionLimits, 'thread_bindings.collection_limits'))) {
      if (!(key in inputIds) || !marked.has(inputIds[key])) {
        throw new FlowError(400, 'FLOW_REQUEST_INVALID',
          `thread_bindings.collection_limits must name inputs listed in thread_bindings.collections: ${key} is not one`)
      }
      const limit = object(entry, `thread_bindings.collection_limits.${key}`)
      const names = Object.keys(limit)
      if (!names.length || names.some((name) => name !== 'max_bytes' && name !== 'resource_seconds')
        || names.some((name) => !Number.isSafeInteger(limit[name]) || (limit[name] as number) <= 0)) {
        throw new FlowError(400, 'FLOW_REQUEST_INVALID',
          `thread_bindings.collection_limits.${key} holds max_bytes and/or resource_seconds, each a whole number above 0`)
      }
      limits[inputIds[key]] = limit
    }
    bindings.collection_limits = limits
  }

  return {
    configuration: {
      id: configurationId,
      label: configuration.label,
      description: configuration.description ?? null,
      keywords: configuration.keywords ?? null,
      usage_notes: configuration.usage_notes ?? null,
      owner_username: username,
      inputs: { data: inputs },
      outputs: { data: outputs },
      parameters: { data: parameters },
    },
    flow: {
      configuration_id: configurationId,
      outputs_json: outputsJson,
      thread_bindings_json: bindings,
      settings_json: plan.check.settings,
      steps: {
        data: plan.check.steps.map((step: Json) => ({
          position: step.position,
          etl_process_id: step.etl_process_id,
          settings_json: step.settings,
          wires_json: step.wires,
          pause_after: step.pause_after,
        })),
      },
    },
    parameterIds,
  }
}

/** The adapter's address and the headers that identify this call to it: the
 *  caller's own token, which the adapter verifies, and the shared service secret,
 *  which proves the call came through the catalog (the adapter's front door). The
 *  secret is its own setting; with none set only the token is sent. */
function adapterTarget(authorization: string): { base: string; headers: Record<string, string> } {
  const base = process.env.SVO_ADAPTER_API_URL
  if (!base) {
    throw new FlowError(503, 'FLOWS_NOT_CONFIGURED', 'this deployment has no SVO adapter to check a flow with')
  }
  const secret = process.env.SVO_ADAPTER_INTERNAL_SERVICE_SECRET
  return {
    base: base.replace(/\/$/, ''),
    headers: {
      'Content-Type': 'application/json',
      Authorization: authorization,
      // Not X-Ensemble-Manager-Secret: both calls act for the signed-in user, so the secret
      // only opens the adapter's front door and its own owner checks stay in force.
      ...(secret ? { 'X-Front-Door-Secret': secret } : {}),
    },
  }
}

async function checkWithAdapter(check: Json, authorization: string): Promise<Json> {
  const { base, headers } = adapterTarget(authorization)
  let response: Response
  try {
    response = await globalThis.fetch(`${base}/flows/check`, {
      method: 'POST',
      headers,
      body: JSON.stringify(check),
      signal: AbortSignal.timeout(30_000),
    })
  } catch {
    throw new FlowError(502, 'FLOW_CHECK_UNAVAILABLE', 'the SVO adapter could not be reached to check the flow')
  }
  if (response.status === 401) throw new FlowError(401, 'TAPIS_AUTH_REQUIRED', 'a valid Tapis bearer token is required')
  if (!response.ok) throw new FlowError(502, 'FLOW_CHECK_UNAVAILABLE', `the SVO adapter answered ${response.status}`)
  return (await response.json()) as Json
}

const EXISTING = gql`
  query FlowParents($software: String!, $version: String!) {
    modelcatalog_software_by_pk(id: $software) { id }
    modelcatalog_software_version_by_pk(id: $version) { id software_id }
  }
`

const REPLACED = gql`
  query FlowReplaced($id: String!) {
    modelcatalog_configuration_by_pk(id: $id) {
      id
      owner_username
      replaced_by
      software_version { software_id }
      parent_configuration { software_version { software_id } }
    }
  }
`

/** Yesterday's UTC date as YYYY-MM-DD: the day a replaced configuration stops being offered. */
export function yesterdayUtc(now: number = Date.now()): string {
  return new Date(now - 24 * 60 * 60 * 1000).toISOString().slice(0, 10)
}

/**
 * The configuration a new flow replaces, checked before anything is written. It must
 * exist, be the caller's, belong to the flow's software and not be replaced already.
 * The database trigger holds the owner and software rules again for direct writes.
 */
async function checkReplaced(replaces: string, plan: FlowRegistration, username: string): Promise<void> {
  if (replaces === plan.configurationId) {
    throw new FlowError(400, 'FLOW_REQUEST_INVALID', 'replaces cannot name the flow being registered')
  }
  const old = ((await readClient.query({
    query: REPLACED,
    variables: { id: replaces },
    fetchPolicy: 'no-cache',
  })).data as Json)?.modelcatalog_configuration_by_pk
  if (!old) throw new FlowError(400, 'FLOW_REPLACES_NOT_FOUND', 'replaces names a configuration that does not exist')
  if (old.owner_username !== username) {
    throw new FlowError(403, 'FLOW_REPLACES_NOT_OWNED', 'replaces names a configuration you do not own')
  }
  const software = old.software_version?.software_id ?? old.parent_configuration?.software_version?.software_id
  if (software !== plan.softwareId) {
    throw new FlowError(400, 'FLOW_REPLACES_OTHER_SOFTWARE', 'replaces names a configuration of a different software')
  }
  if (old.replaced_by) {
    throw new FlowError(400, 'FLOW_REPLACES_ALREADY_REPLACED', 'replaces names a configuration that is already replaced')
  }
}

/** The one mutation that writes a flow. Which parent rows it creates depends on
 *  which already exist; the configuration and the flow are always new. With
 *  `replaces`, the old configuration is retired and linked in the same transaction. */
export function registrationMutation(softwareExists: boolean, versionExists: boolean, replaces = false): string {
  const parent = versionExists
    ? 'insert_modelcatalog_configuration_one(object: $parent) { id }'
    : softwareExists
      ? 'insert_modelcatalog_software_version_one(object: $parent) { id }'
      : 'insert_modelcatalog_software_one(object: $parent) { id }'
  const type = versionExists
    ? 'modelcatalog_configuration_insert_input'
    : softwareExists ? 'modelcatalog_software_version_insert_input' : 'modelcatalog_software_insert_input'
  // Two fields of one mutation run in one transaction: if the flow is refused,
  // the configuration and everything under it is rolled back too.
  return `
    mutation RegisterFlow($parent: ${type}!, $flow: modelcatalog_configuration_flow_insert_input!${replaces ? ', $old: String!, $retire: modelcatalog_configuration_set_input!' : ''}) {
      ${parent}
      insert_modelcatalog_configuration_flow_one(object: $flow) { configuration_id }${replaces ? `
      update_modelcatalog_configuration_by_pk(pk_columns: {id: $old}, _set: $retire) { id }` : ''}
    }
  `
}

export async function custom_flows_post(req: any, reply: any): Promise<void> {
  try {
    const authorization = req.headers?.authorization as string | undefined
    const username = usernameFromBearer(authorization)
    if (!authorization || !username) {
      throw new FlowError(401, 'TAPIS_AUTH_REQUIRED', 'a valid Tapis bearer token is required')
    }
    const body = object(req.body, 'body')
    const plan = planRegistration(body)
    const replaces = fullId(body.replaces, 'replaces')
    if (replaces) await checkReplaced(replaces, plan, username)

    const checked = await checkWithAdapter(plan.check, authorization)
    if (checked.ok !== true) {
      throw new FlowError(422, 'FLOW_DOES_NOT_CHECK_OUT', 'the flow does not fit its pieces', {
        problems: checked.problems ?? [],
      })
    }
    const rows = buildRows(body, plan, checked.pieces ?? {}, username)

    const existing = (await readClient.query({
      query: EXISTING,
      variables: { software: plan.softwareId, version: plan.versionId },
      fetchPolicy: 'no-cache',
    })).data as Json
    const softwareExists = Boolean(existing.modelcatalog_software_by_pk)
    const version = existing.modelcatalog_software_version_by_pk
    if (version && version.software_id !== plan.softwareId) {
      throw new FlowError(400, 'FLOW_REQUEST_INVALID', 'version.id belongs to a different software')
    }

    const software = object(body.software, 'software')
    const versionBody = object(body.version, 'version')
    const versionRow = {
      id: plan.versionId,
      label: versionBody.label,
      version_id: versionBody.version_id ?? null,
      description: versionBody.description ?? null,
      has_source_code: versionBody.source_code ?? null,
    }
    const parent = version
      ? { ...rows.configuration, software_version_id: plan.versionId }
      : softwareExists
        ? { ...versionRow, software_id: plan.softwareId, configurations: { data: [rows.configuration] } }
        : {
            id: plan.softwareId,
            label: software.label,
            description: software.description ?? null,
            keywords: software.keywords ?? null,
            license: software.license ?? null,
            website: software.website ?? null,
            has_documentation: software.documentation ?? null,
            has_purpose: software.purpose ?? null,
            type: MODEL_TYPE,
            versions: { data: [{ ...versionRow, configurations: { data: [rows.configuration] } }] },
          }

    const written = await getWriteClient(authorization).mutate({
      mutation: gql`${registrationMutation(softwareExists, Boolean(version), Boolean(replaces))}`,
      variables: {
        parent,
        flow: rows.flow,
        ...(replaces
          ? { old: replaces, retire: { valid_until: yesterdayUtc(), replaced_by: plan.configurationId } }
          : {}),
      },
    })
    // Hasura answers null, not an error, when its row filter hid the old configuration from
    // the update. The new flow is in by then, so say plainly that the old one was not retired.
    const retired = replaces ? Boolean((written as any)?.data?.update_modelcatalog_configuration_by_pk) : undefined
    if (replaces && !retired) req.log?.warn?.({ replaces }, 'Flow registered, but the configuration it replaces was not retired')
    reply.code(201).send({
      software_id: plan.softwareId,
      version_id: plan.versionId,
      configuration_id: plan.configurationId,
      ...(replaces ? { replaces, replaces_retired: retired } : {}),
      ...(replaces && !retired
        ? { warning: 'The flow is registered, but the configuration it replaces was not retired or linked to it' }
        : {}),
      inputs: plan.inputIds,
      settings: rows.parameterIds,
    })
  } catch (error: any) {
    if (error instanceof FlowError) {
      reply.code(error.status).send({ error: error.message, code: error.code, ...error.details })
      return
    }
    const message = String(error?.message ?? '')
    req.log?.error({ err: error }, 'Flow registration failed')
    if (/check constraint of an insert\/update permission has failed|a step can only be added/i.test(message)) {
      reply.code(403).send({
        error: 'Not permitted: the flow names a piece you cannot see, or a model or version you may not add to',
        code: 'FLOW_NOT_PERMITTED',
      })
      return
    }
    if (/uniqueness violation|duplicate key/i.test(message)) {
      reply.code(409).send({ error: 'A configuration, input or setting with that id already exists', code: 'FLOW_EXISTS' })
      return
    }
    if (/foreign key violation/i.test(message)) {
      reply.code(400).send({
        error: 'The flow names a standard variable or a piece that is not in the catalog',
        code: 'FLOW_REQUEST_INVALID',
        details: message,
      })
      return
    }
    reply.code(502).send({ error: 'The catalog refused the flow', code: 'FLOW_WRITE_FAILED', details: message })
  }
}

/**
 * A read of a stored flow that the adapter answers: this route only carries the
 * caller's token and the service secret to it. The adapter still verifies the token
 * itself and names no piece the caller cannot see, so nothing is decided here.
 */
async function relayFlowRead(req: any, reply: any, what: 'availability' | 'settings', code: string): Promise<void> {
  try {
    const authorization = req.headers?.authorization as string | undefined
    if (!authorization || !usernameFromBearer(authorization)) {
      throw new FlowError(401, 'TAPIS_AUTH_REQUIRED', 'a valid Tapis bearer token is required')
    }
    const id = fullId(req.params?.id, 'id')
    if (!id) throw new FlowError(400, 'FLOW_REQUEST_INVALID', 'a flow id is required')
    const { base, headers } = adapterTarget(authorization)
    let response: Response
    try {
      response = await globalThis.fetch(`${base}/flows/${encodeURIComponent(id)}/${what}`, {
        method: 'GET',
        headers,
        signal: AbortSignal.timeout(30_000),
      })
    } catch {
      throw new FlowError(502, code, 'the SVO adapter could not be reached')
    }
    if (response.status === 401) throw new FlowError(401, 'TAPIS_AUTH_REQUIRED', 'a valid Tapis bearer token is required')
    if (response.status === 422) {
      // FLOW_NOT_FOUND: the configuration does not exist or is not a flow.
      const body = (await response.json().catch(() => ({}))) as Json
      reply.code(422).send(body.detail ?? body)
      return
    }
    if (!response.ok) {
      throw new FlowError(502, code, `the SVO adapter answered ${response.status}`)
    }
    reply.code(200).send(await response.json())
  } catch (error: any) {
    if (error instanceof FlowError) {
      reply.code(error.status).send({ error: error.message, code: error.code, ...error.details })
      return
    }
    req.log?.error({ err: error }, `Flow ${what} failed`)
    reply.code(502).send({ error: `The flow ${what} could not be read`, code })
  }
}

/** GET /flows/{id}/availability: whether the caller could run each step of a stored flow. */
export async function custom_flows_id_availability_get(req: any, reply: any): Promise<void> {
  return relayFlowRead(req, reply, 'availability', 'FLOW_AVAILABILITY_UNAVAILABLE')
}

/**
 * GET /flows/{id}/settings: a stored flow's settings as a runner meets them (title,
 * explanation, choices, bounds, the value a run starts from, whether the author fixed
 * it, and whether it is shown, advanced or hidden).
 */
export async function custom_flows_id_settings_get(req: any, reply: any): Promise<void> {
  return relayFlowRead(req, reply, 'settings', 'FLOW_SETTINGS_UNAVAILABLE')
}

/**
 * One startup warning when an adapter is configured but the shared service secret
 * is not. Without it the adapter's front door (when on) refuses every flow call,
 * and with the front door off the adapter has no proof the call came through the
 * catalog. Names the setting, never a value. Returns whether it warned.
 */
export function warnIfAdapterSecretMissing(log: { warn: (message: string) => void }): boolean {
  if (!process.env.SVO_ADAPTER_API_URL || process.env.SVO_ADAPTER_INTERNAL_SERVICE_SECRET) return false
  log.warn(
    'SVO_ADAPTER_API_URL is set but SVO_ADAPTER_INTERNAL_SERVICE_SECRET is not: flow checks are sent ' +
      'to the adapter without the shared service secret'
  )
  return true
}
