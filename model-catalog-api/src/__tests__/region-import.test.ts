import { createSign, generateKeyPairSync } from 'node:crypto'

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

const { mockQuery, mockMutate } = vi.hoisted(() => ({
  mockQuery: vi.fn(),
  mockMutate: vi.fn(),
}))

vi.mock('../hasura/client.js', () => ({
  readClient: { query: mockQuery, mutate: mockMutate },
  gql: (strings: TemplateStringsArray, ...values: unknown[]) =>
    strings.reduce((text, part, index) => text + part + (values[index] ?? ''), ''),
}))

import {
  custom_regions_import_post,
  RegionImportError,
  regionImportBodyLimit,
  validateRegionImport,
} from '../region-import.js'
import { slugifyRegionCategory, validateRegionCategory } from '../region-category.js'

const polygon = JSON.stringify({
  type: 'Polygon',
  coordinates: [[[0, 0], [1, 0], [1, 1], [0, 0]]],
})

describe('region import validation', () => {
  it('normalizes a valid import payload', () => {
    expect(validateRegionImport({
      parent_region_id: 'texas',
      category_id: 'administrative',
      regions: [{ id: 'texas__one', name: 'One', geometries: [polygon] }],
    })).toEqual({
      parent_region_id: 'texas',
      category_id: 'administrative',
      regions: [{ id: 'texas__one', name: 'One', geometries: [polygon] }],
    })
  })

  it('rejects duplicate IDs before the Hasura mutation', () => {
    expect(() => validateRegionImport({
      parent_region_id: 'texas',
      category_id: 'administrative',
      regions: [
        { id: 'same', name: 'One', geometries: [polygon] },
        { id: 'same', name: 'Two', geometries: [polygon] },
      ],
    })).toThrowError(new RegionImportError(409, 'Duplicate region id: same'))
  })

  it('rejects malformed geometries', () => {
    expect(() => validateRegionImport({
      parent_region_id: 'texas',
      category_id: 'administrative',
      regions: [{ id: 'bad', name: 'Bad', geometries: [{ type: 'Polygon', coordinates: [] }] }],
    })).toThrow('Geometry coordinates cannot be empty')
  })

  it('makes regions top-level when no parent is given, with or without a category', () => {
    expect(validateRegionImport({
      regions: [{ id: 'colorado', name: 'Colorado', geometries: [polygon] }],
    })).toEqual({
      parent_region_id: null,
      category_id: null,
      regions: [{ id: 'colorado', name: 'Colorado', geometries: [polygon] }],
    })
    expect(validateRegionImport({
      category_id: 'administrative',
      regions: [{ id: 'denver', name: 'Denver', geometries: [polygon] }],
    })).toMatchObject({ parent_region_id: null, category_id: 'administrative' })
  })

  it('takes a new parent made by the same import, with a category for the regions under it', () => {
    expect(validateRegionImport({
      new_parent: { id: 'colorado', name: 'Colorado', geometries: [polygon] },
      category_id: 'administrative',
      regions: [{ id: 'colorado__denver', name: 'Denver', geometries: [polygon] }],
    })).toEqual({
      parent_region_id: null,
      new_parent: { id: 'colorado', name: 'Colorado', geometries: [polygon] },
      category_id: 'administrative',
      regions: [{ id: 'colorado__denver', name: 'Denver', geometries: [polygon] }],
    })
    expect(() => validateRegionImport({
      new_parent: { id: 'colorado', name: 'Colorado', geometries: [polygon] },
      regions: [{ id: 'colorado__denver', name: 'Denver', geometries: [polygon] }],
    })).toThrow('category_id is required for regions under a parent')
    expect(() => validateRegionImport({
      parent_region_id: 'texas',
      new_parent: { id: 'colorado', name: 'Colorado', geometries: [polygon] },
      category_id: 'administrative',
      regions: [{ id: 'x', name: 'X', geometries: [polygon] }],
    })).toThrow('Give parent_region_id or new_parent, not both')
    expect(() => validateRegionImport({
      new_parent: { id: 'colorado', name: 'Colorado', geometries: [polygon] },
      category_id: 'administrative',
      regions: [{ id: 'colorado', name: 'Same id', geometries: [polygon] }],
    })).toThrowError(new RegionImportError(409, 'Duplicate region id: colorado'))
  })

  it('refuses the dataset_area category, which only the ensemble manager writes', () => {
    expect(() => validateRegionImport({
      category_id: 'dataset_area',
      regions: [{ id: 'brazil', name: 'Brazil', geometries: [polygon] }],
    })).toThrowError(new RegionImportError(400, "Category 'dataset_area' is reserved for dataset areas"))
  })

  it('refuses region ids with the dataset-area prefix, for regions and a new parent', () => {
    const reserved = new RegionImportError(400, "Region ids starting 'dataset-area-' are reserved for dataset areas")
    expect(() => validateRegionImport({
      regions: [{ id: 'dataset-area-0123456789abcdef', name: 'X', geometries: [polygon] }],
    })).toThrowError(reserved)
    expect(() => validateRegionImport({
      new_parent: { id: 'dataset-area-0123456789abcdef', name: 'X', geometries: [polygon] },
      category_id: 'administrative',
      regions: [{ id: 'child', name: 'Child', geometries: [polygon] }],
    })).toThrowError(reserved)
  })

  it('uses the configured request body limit', () => {
    const previous = process.env.REGION_IMPORT_BODY_LIMIT
    process.env.REGION_IMPORT_BODY_LIMIT = '1234'
    expect(regionImportBodyLimit()).toBe(1234)
    if (previous === undefined) delete process.env.REGION_IMPORT_BODY_LIMIT
    else process.env.REGION_IMPORT_BODY_LIMIT = previous
  })
})

describe('region category validation', () => {
  it('normalizes a subcategory name into a stable ID', () => {
    expect(validateRegionCategory({
      parent_category_id: 'hydrology',
      name: 'Aquifer GAMs',
      citation: 'TWDB',
    })).toEqual({
      parent_category_id: 'hydrology',
      id: 'aquifer_gams',
      name: 'Aquifer GAMs',
      citation: 'TWDB',
    })
  })

  it('rejects names that cannot produce a category ID', () => {
    expect(slugifyRegionCategory('---')).toBe('')
    expect(() => validateRegionCategory({
      parent_category_id: 'hydrology',
      name: '---',
    })).toThrowError(new RegionImportError(400, 'Category name must contain a letter or number'))
  })

  it('rejects an invalid citation type', () => {
    expect(() => validateRegionCategory({
      parent_category_id: 'hydrology',
      name: 'Aquifer GAMs',
      citation: 42,
    })).toThrowError(new RegionImportError(400, 'citation must be a string'))
  })
})

describe('region import write', () => {
  const body = {
    parent_region_id: 'global',
    category_id: 'administrative',
    regions: [{ id: 'global__one', name: 'One', geometries: [polygon] }],
  }

  function fakeReply() {
    const reply = { statusCode: 0, payload: undefined as unknown, code: vi.fn(), send: vi.fn() }
    reply.code.mockImplementation((status: number) => { reply.statusCode = status; return reply })
    reply.send.mockImplementation((payload: unknown) => { reply.payload = payload; return reply })
    return reply
  }

  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
  const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url')

  function curatorToken(): string {
    const header = encode({ alg: 'RS256', typ: 'JWT' })
    const claims = encode({
      iss: 'https://portals.tapis.io/v3/tokens',
      exp: Math.floor(Date.now() / 1000) + 300,
      'tapis/tenant_id': 'portals',
      'tapis/username': 'curator',
    })
    const signer = createSign('RSA-SHA256')
    signer.update(`${header}.${claims}`)
    return `${header}.${claims}.${signer.sign(privateKey).toString('base64url')}`
  }

  const curatorRow = { data: { region_curator: [{ tenant_id: 'portals', username: 'curator' }] } }

  async function post(payload: object = body): Promise<ReturnType<typeof fakeReply>> {
    const reply = fakeReply()
    await custom_regions_import_post(
      { body: payload, headers: { authorization: `Bearer ${curatorToken()}` }, log: { error: vi.fn() } },
      reply,
    )
    return reply
  }

  beforeAll(() => {
    process.env.TAPIS_JWKS_URI = 'https://keys.test/region-import'
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ result: { public_key: publicKey.export({ type: 'spki', format: 'pem' }) } })),
    )
  })

  afterAll(() => {
    delete process.env.TAPIS_JWKS_URI
    vi.restoreAllMocks()
  })

  beforeEach(() => {
    mockQuery.mockReset()
    mockMutate.mockReset()
    mockQuery.mockResolvedValueOnce(curatorRow)
  })

  it('rejects a parent region that does not exist without writing', async () => {
    mockQuery.mockResolvedValueOnce({ data: { region_by_pk: null } })
    const reply = await post()
    expect(reply.statusCode).toBe(400)
    expect(reply.payload).toEqual({ error: "Parent region 'global' does not exist" })
    expect(mockMutate).not.toHaveBeenCalled()
  })

  it('rejects a category that does not exist without writing', async () => {
    mockQuery.mockResolvedValueOnce({ data: { region_by_pk: { id: 'global' } } })
    mockQuery.mockResolvedValueOnce({ data: { region_category_by_pk: null } })
    const reply = await post()
    expect(reply.statusCode).toBe(400)
    expect(reply.payload).toEqual({ error: "Region category 'administrative' does not exist" })
    expect(mockMutate).not.toHaveBeenCalled()
  })

  it('reports a foreign key failure as a 400', async () => {
    mockQuery.mockResolvedValueOnce({ data: { region_by_pk: { id: 'global' } } })
    mockQuery.mockResolvedValueOnce({ data: { region_category_by_pk: { id: 'administrative' } } })
    mockMutate.mockRejectedValue(
      new Error('Foreign key violation. insert or update on table "region" violates foreign key constraint "region_parent_region_id_fkey"'),
    )
    const reply = await post()
    expect(reply.statusCode).toBe(400)
    expect(reply.payload).toEqual({ error: 'The parent region or category does not exist' })
  })

  it('writes a new parent and the regions under it in one mutation', async () => {
    mockQuery.mockResolvedValueOnce({ data: { region_category_by_pk: { id: 'administrative' } } })
    mockMutate.mockResolvedValue({
      data: {
        insert_region_one: { id: 'colorado', name: 'Colorado' },
        insert_region: { returning: [{ id: 'colorado__denver', name: 'Denver' }] },
      },
    })
    const reply = await post({
      new_parent: { id: 'colorado', name: 'Colorado', geometries: [polygon] },
      category_id: 'administrative',
      regions: [{ id: 'colorado__denver', name: 'Denver', geometries: [polygon] }],
    })
    expect(reply.statusCode).toBe(201)
    expect(reply.payload).toEqual({
      count: 1,
      regions: [{ id: 'colorado__denver', name: 'Denver' }],
      parent: { id: 'colorado', name: 'Colorado' },
    })
    expect(mockMutate).toHaveBeenCalledTimes(1)
    const { variables } = mockMutate.mock.calls[0]![0]
    expect(variables.parent).toMatchObject({ id: 'colorado', parent_region_id: null, category_id: null })
    expect(variables.objects[0]).toMatchObject({
      id: 'colorado__denver',
      parent_region_id: 'colorado',
      category_id: 'administrative',
    })
  })

  it('writes top-level regions with no parent and no category', async () => {
    mockMutate.mockResolvedValue({
      data: { insert_region: { returning: [{ id: 'colorado', name: 'Colorado' }] } },
    })
    const reply = await post({ regions: [{ id: 'colorado', name: 'Colorado', geometries: [polygon] }] })
    expect(reply.statusCode).toBe(201)
    // Neither a parent nor a category to look up.
    expect(mockQuery).toHaveBeenCalledTimes(1)
    const { variables } = mockMutate.mock.calls[0]![0]
    expect(variables.objects[0]).toMatchObject({ id: 'colorado', parent_region_id: null, category_id: null })
  })

  it('writes top-level regions grouped under a category, checking the category exists', async () => {
    mockQuery.mockResolvedValue({ data: { region_category_by_pk: { id: 'administrative' } } })
    mockMutate.mockResolvedValue({
      data: { insert_region: { returning: [{ id: 'denver', name: 'Denver' }] } },
    })
    const reply = await post({
      category_id: 'administrative',
      regions: [{ id: 'denver', name: 'Denver', geometries: [polygon] }],
    })
    expect(reply.statusCode).toBe(201)
    const { variables } = mockMutate.mock.calls[0]![0]
    expect(variables.objects[0]).toMatchObject({
      id: 'denver',
      parent_region_id: null,
      category_id: 'administrative',
    })
  })
})
