/**
 * A list of configurations leaves retired ones out unless asked.
 *
 * A configuration (a model or a flow) is retired by setting `valid_until` to a date. The
 * tests go through the real router too, because fastify-openapi-glue strips a query
 * parameter the OpenAPI document does not declare.
 */

import { describe, it, expect, vi, beforeEach, afterAll } from 'vitest'

const { mockQuery } = vi.hoisted(() => ({ mockQuery: vi.fn() }))

vi.mock('../hasura/client.js', async () => {
  const actual = await vi.importActual<typeof import('@apollo/client/core')>(
    '@apollo/client/core',
  )
  return {
    readClient: { query: mockQuery },
    getWriteClient: vi.fn(),
    gql: actual.gql,
  }
})

import { print } from 'graphql'
import { buildApp } from '../app.js'
import { NOT_RETIRED_WHERE, todayUtc } from '../retired.js'
import type { FastifyInstance } from 'fastify'

let app: FastifyInstance

async function getApp(): Promise<FastifyInstance> {
  if (!app) {
    app = await buildApp()
    await app.ready()
  }
  return app
}

afterAll(async () => {
  if (app) await app.close()
})

function lastQuery(): { text: string; variables: Record<string, unknown> } {
  const call = mockQuery.mock.calls[mockQuery.mock.calls.length - 1][0]
  return { text: print(call.query), variables: call.variables }
}

describe('todayUtc', () => {
  it('is the UTC day, the day flows.ts counts from when it retires a flow', () => {
    expect(todayUtc(new Date('2026-12-16T23:30:00-06:00'))).toBe('2026-12-17')
    expect(todayUtc()).toMatch(/^\d{4}-\d{2}-\d{2}$/)
  })
})

describe('NOT_RETIRED_WHERE', () => {
  it('keeps a blank value, a date today or later, and a value that is not a date', () => {
    expect(NOT_RETIRED_WHERE).toContain('valid_until: { _is_null: true }')
    expect(NOT_RETIRED_WHERE).toContain('valid_until: { _gte: $today }')
    expect(NOT_RETIRED_WHERE).toContain('_nsimilar')
  })
})

describe.each(['modelconfigurations', 'modelconfigurationsetups', 'configurationsetups'])(
  'GET /v2.0.0/%s',
  (resource) => {
    beforeEach(() => { mockQuery.mockReset() })

    it('leaves retired configurations out by default', async () => {
      mockQuery.mockResolvedValueOnce({ data: { modelcatalog_configuration: [] } })
      const res = await (await getApp()).inject({ method: 'GET', url: `/v2.0.0/${resource}` })

      expect(res.statusCode).toBe(200)
      const { text, variables } = lastQuery()
      expect(text).toContain('_is_null: true')
      expect(text).toContain('_gte: $today')
      expect(variables.today).toBe(todayUtc())
    })

    it('includes them when include_retired is true', async () => {
      mockQuery.mockResolvedValueOnce({ data: { modelcatalog_configuration: [] } })
      const res = await (await getApp()).inject({
        method: 'GET',
        url: `/v2.0.0/${resource}?include_retired=true`,
      })

      expect(res.statusCode).toBe(200)
      const { text, variables } = lastQuery()
      expect(text).not.toContain('valid_until: {')
      expect(variables).not.toHaveProperty('today')
    })
  },
)

describe('GET /v2.0.0/custom/modelconfigurationsetups/variable', () => {
  beforeEach(() => { mockQuery.mockReset() })

  it('leaves retired configurations out', async () => {
    mockQuery.mockResolvedValueOnce({ data: { modelcatalog_configuration: [] } })
    const res = await (await getApp()).inject({
      method: 'GET',
      url: '/v2.0.0/custom/modelconfigurationsetups/variable?label=x',
    })

    expect(res.statusCode).toBe(200)
    const { text, variables } = lastQuery()
    expect(text).toContain('_gte: $today')
    expect(variables.today).toBe(todayUtc())
  })
})

describe('lists of other things', () => {
  beforeEach(() => { mockQuery.mockReset() })

  it('are not filtered: only configurations can be retired', async () => {
    mockQuery.mockResolvedValueOnce({ data: { modelcatalog_standard_variable: [] } })
    const res = await (await getApp()).inject({ method: 'GET', url: '/v2.0.0/standardvariables' })

    expect(res.statusCode).toBe(200)
    expect(lastQuery().variables).not.toHaveProperty('today')
  })
})
