import { validatedApp } from "@/test/validatedApp";
import request from "supertest";
import jwt from "jsonwebtoken";
import regionsRouter from "@/api/api-v1/paths/regions";
import regionsService, { canonicalizeGeometry } from "./regionsService";
import { insertRegionIfAbsent } from "@/classes/graphql/graphql_functions";
import { getRegionCategoryId } from "@/classes/graphql/graphql_functions_v2";

jest.mock("@/classes/mint/mint-functions", () => ({
    getConfiguration: jest.fn().mockReturnValue({
        auth: { public_key: "test-key", algorithms: ["HS256"] },
        data_catalog_api: "https://ckan.test/",
        data_catalog_key: "SERVICE-KEY"
    })
}));
jest.mock("@/classes/graphql/graphql_functions", () => ({ insertRegionIfAbsent: jest.fn() }));
jest.mock("@/classes/graphql/graphql_functions_v2", () => ({
    checkRegionExistsById: jest.fn(),
    getRegionCategoryId: jest.fn()
}));

const bearer = `Bearer ${jwt.sign({ "tapis/username": "alice" }, "test-key", { algorithm: "HS256" })}`;

// Counter-clockwise square with a clockwise hole.
const square = [
    [0, 0],
    [4, 0],
    [4, 4],
    [0, 4],
    [0, 0]
];
const hole = [
    [1, 1],
    [1, 2],
    [2, 2],
    [2, 1],
    [1, 1]
];

describe("canonicalizeGeometry", () => {
    const base = canonicalizeGeometry({ type: "Polygon", coordinates: [square, hole] });

    it("gives the same id however the ring is rotated", () => {
        const rotated = [square[2], square[3], square[0], square[1], square[2]];
        const other = canonicalizeGeometry({ type: "Polygon", coordinates: [rotated, hole] });
        expect(other.id).toBe(base.id);
    });

    it("gives the same id for either winding order", () => {
        const reversedOuter = [...square].reverse();
        const reversedHole = [...hole].reverse();
        const other = canonicalizeGeometry({
            type: "Polygon",
            coordinates: [reversedOuter, reversedHole]
        });
        expect(other.id).toBe(base.id);
    });

    it("rounds coordinates to six decimals", () => {
        const noisy = square.map(([x, y]) => [x + 0.00000012, y - 0.00000012]);
        const other = canonicalizeGeometry({ type: "Polygon", coordinates: [noisy, hole] });
        expect(other.id).toBe(base.id);
    });

    it("treats a repeated closing vertex like an absent one and stores a closed ring", () => {
        const stored = base.geometry.coordinates as number[][][];
        expect(stored[0][0]).toEqual(stored[0][stored[0].length - 1]);
        expect(stored[0]).toHaveLength(5);
        expect(stored[0][0]).toEqual([0, 0]);
    });

    it("orients outer rings counter-clockwise and holes clockwise", () => {
        const [outer, inner] = base.geometry.coordinates as number[][][];
        const area = (ring: number[][]) =>
            ring.slice(0, -1).reduce((sum, [x1, y1], i, all) => {
                const [x2, y2] = all[(i + 1) % all.length];
                return sum + (x1 * y2 - x2 * y1);
            }, 0);
        expect(area(outer)).toBeGreaterThan(0);
        expect(area(inner)).toBeLessThan(0);
    });

    it("sorts MultiPolygon parts", () => {
        const far = square.map(([x, y]) => [x + 10, y]);
        const a = canonicalizeGeometry({ type: "MultiPolygon", coordinates: [[square], [far]] });
        const b = canonicalizeGeometry({ type: "MultiPolygon", coordinates: [[far], [square]] });
        expect(a.id).toBe(b.id);
        expect(a.geometry.type).toBe("MultiPolygon");
    });

    it.each([
        ["a Point", { type: "Point", coordinates: [0, 0] }],
        [
            "an open ring",
            {
                type: "Polygon",
                coordinates: [
                    [
                        [0, 0],
                        [1, 0],
                        [1, 1],
                        [0, 1]
                    ]
                ]
            }
        ],
        [
            "out-of-range coordinates",
            {
                type: "Polygon",
                coordinates: [
                    [
                        [0, 0],
                        [200, 0],
                        [200, 1],
                        [0, 0]
                    ]
                ]
            }
        ],
        [
            "a ring with too few positions",
            {
                type: "Polygon",
                coordinates: [
                    [
                        [0, 0],
                        [1, 1],
                        [0, 0]
                    ]
                ]
            }
        ],
        [
            "a zero-area ring",
            {
                type: "Polygon",
                coordinates: [
                    [
                        [0, 0],
                        [1, 1],
                        [2, 2],
                        [0, 0]
                    ]
                ]
            }
        ],
        ["a non-object", "not geojson"]
    ])("rejects %s as REGION_INVALID", (_label, geojson) => {
        expect(() => canonicalizeGeometry(geojson)).toThrow(
            expect.objectContaining({ statusCode: 422, code: "REGION_INVALID" })
        );
    });

    it("rejects more vertices than the cap", () => {
        process.env.REGION_MAX_VERTICES = "4";
        try {
            expect(() => canonicalizeGeometry({ type: "Polygon", coordinates: [square] })).toThrow(
                expect.objectContaining({ code: "REGION_INVALID" })
            );
        } finally {
            delete process.env.REGION_MAX_VERTICES;
        }
    });

    it("rejects a geometry over the byte cap", () => {
        process.env.REGION_MAX_BYTES = "50";
        try {
            expect(() => canonicalizeGeometry({ type: "Polygon", coordinates: [square] })).toThrow(
                expect.objectContaining({ code: "REGION_INVALID" })
            );
        } finally {
            delete process.env.REGION_MAX_BYTES;
        }
    });
});

describe("canonicalizeGeometry with Features", () => {
    const bare = {
        type: "Polygon",
        coordinates: [
            [
                [-97.35, 31.4],
                [-96.95, 31.4],
                [-96.95, 31.7],
                [-97.35, 31.7],
                [-97.35, 31.4]
            ]
        ]
    };
    const collection = {
        type: "FeatureCollection",
        features: [{ type: "Feature", properties: {}, geometry: bare }]
    };

    it("gives a FeatureCollection and a Feature the same id as the bare Polygon", () => {
        const id = canonicalizeGeometry(bare).id;
        expect(canonicalizeGeometry(collection).id).toBe(id);
        expect(canonicalizeGeometry(collection.features[0]).id).toBe(id);
    });

    it("collects polygon parts into a MultiPolygon and ignores other features", () => {
        const far = [
            [
                [-96, 31],
                [-95, 31],
                [-95, 32],
                [-96, 32],
                [-96, 31]
            ]
        ];
        const result = canonicalizeGeometry({
            type: "FeatureCollection",
            features: [
                { type: "Feature", geometry: bare },
                { type: "Feature", geometry: { type: "Point", coordinates: [0, 0] } },
                { type: "Feature", geometry: { type: "MultiPolygon", coordinates: [far] } }
            ]
        });
        expect(result.geometry.type).toBe("MultiPolygon");
        expect((result.geometry.coordinates as unknown[]).length).toBe(2);
    });

    it("rejects a collection with no polygon", () => {
        expect(() =>
            canonicalizeGeometry({
                type: "FeatureCollection",
                features: [{ type: "Feature", geometry: { type: "Point", coordinates: [0, 0] } }]
            })
        ).toThrow(expect.objectContaining({ statusCode: 422, code: "REGION_INVALID" }));
    });
});

describe("regionsService.createRegion and POST /regions", () => {
    const insert = insertRegionIfAbsent as jest.Mock;
    const app = validatedApp((server) => server.use("/regions", regionsRouter(regionsService)), "");

    beforeEach(() => insert.mockReset());

    it("stores one row for the same shape twice and reports created only the first time", async () => {
        const rows = new Map<string, unknown>();
        insert.mockImplementation(async (object) => {
            if (rows.has(object.id)) return false;
            rows.set(object.id, object);
            return true;
        });
        const body = { name: "Waco", geojson: { type: "Polygon", coordinates: [square] } };
        const first = await request(app).post("/regions").set("Authorization", bearer).send(body);
        const redrawn = {
            name: "Waco again",
            geojson: {
                type: "Polygon",
                coordinates: [[square[2], square[3], square[0], square[1], square[2]]]
            }
        };
        const second = await request(app)
            .post("/regions")
            .set("Authorization", bearer)
            .send(redrawn);

        expect(first.status).toBe(200);
        expect(first.body.created).toBe(true);
        expect(first.body.region_id).toMatch(/^aoi-[0-9a-f]{16}$/);
        expect(second.body).toEqual({ region_id: first.body.region_id, created: false });
        expect(rows.size).toBe(1);
    });

    it("inserts the region with its geometry, default category and no parent", async () => {
        insert.mockResolvedValue(true);
        await request(app)
            .post("/regions")
            .set("Authorization", bearer)
            .send({ name: "Waco", geojson: { type: "Polygon", coordinates: [square] } });
        const object = insert.mock.calls[0][0];
        expect(object.category_id).toBe("subsidence_aoi");
        expect(object.parent_region_id).toBeNull();
        expect(object.geometries.data).toHaveLength(1);
        expect(JSON.parse(object.geometries.data[0].geometry).type).toBe("Polygon");
    });

    it("ignores a caller-supplied category and parent", async () => {
        insert.mockResolvedValue(true);
        await request(app)
            .post("/regions")
            .set("Authorization", bearer)
            .send({
                name: "Waco",
                category_id: "curated_reference",
                parent_region_id: "texas",
                geojson: { type: "Polygon", coordinates: [square] }
            });
        expect(insert.mock.calls[0][0]).toMatchObject({
            category_id: "subsidence_aoi",
            parent_region_id: null
        });
    });

    it("strips control characters from the name and rejects an overlong one", async () => {
        insert.mockResolvedValue(true);
        const geojson = { type: "Polygon", coordinates: [square] };
        await request(app)
            .post("/regions")
            .set("Authorization", bearer)
            .send({ name: "Wa\u0000co\n\u001b[31m", geojson });
        expect(insert.mock.calls[0][0].name).toBe("Waco[31m");
        const long = await request(app)
            .post("/regions")
            .set("Authorization", bearer)
            .send({ name: "x".repeat(201), geojson });
        expect(long.status).toBe(422);
    });

    it("rejects a region wider or taller than the span cap", async () => {
        const big = [
            [0, 0],
            [26, 0],
            [26, 1],
            [0, 1],
            [0, 0]
        ];
        const response = await request(app)
            .post("/regions")
            .set("Authorization", bearer)
            .send({ name: "Huge", geojson: { type: "Polygon", coordinates: [big] } });
        expect(response.status).toBe(422);
        expect(response.body.code).toBe("REGION_INVALID");
        expect(response.body.message).toMatch(/too large/);
        expect(insert).not.toHaveBeenCalled();
    });

    it("reports a write failure generically", async () => {
        insert.mockRejectedValue(new Error('violates foreign key constraint "region_parent_fkey"'));
        const response = await request(app)
            .post("/regions")
            .set("Authorization", bearer)
            .send({ name: "Waco", geojson: { type: "Polygon", coordinates: [square] } });
        expect(response.status).toBe(500);
        expect(response.body).toEqual({
            message: "The region could not be saved",
            code: "REGION_WRITE_FAILED"
        });
    });

    // The OpenAPI validator runs before the route, so a body the spec refuses gets its 400
    // before the token is checked. Either way nothing is written.
    it("answers 400 to a forged JWT with a body the spec refuses, and writes nothing", async () => {
        const forged = `Bearer ${jwt.sign({ "tapis/username": "alice" }, "wrong-key", { algorithm: "HS256" })}`;
        const response = await request(app)
            .post("/regions")
            .set("Authorization", forged)
            .send({ geojson: "not even geojson" });
        expect(response.status).toBe(400);
        expect(insert).not.toHaveBeenCalled();
    });

    it("answers 422 REGION_INVALID for a bad geometry and writes nothing", async () => {
        const response = await request(app)
            .post("/regions")
            .set("Authorization", bearer)
            .send({ name: "Bad", geojson: { type: "Point", coordinates: [0, 0] } });
        expect(response.status).toBe(422);
        expect(response.body.code).toBe("REGION_INVALID");
        expect(insert).not.toHaveBeenCalled();
    });

    it("requires a valid bearer token", async () => {
        const none = await request(app)
            .post("/regions")
            .send({ name: "x", geojson: { type: "Polygon", coordinates: [square] } });
        const forged = await request(app)
            .post("/regions")
            .set("Authorization", "Bearer not-a-token")
            .send({ name: "x", geojson: { type: "Polygon", coordinates: [square] } });
        expect(none.status).toBe(401);
        expect(forged.status).toBe(401);
        expect(insert).not.toHaveBeenCalled();
    });
});

describe("POST /regions with kind dataset_area", () => {
    const insert = insertRegionIfAbsent as jest.Mock;
    const categoryOf = getRegionCategoryId as jest.Mock;
    const app = validatedApp((server) => server.use("/regions", regionsRouter(regionsService)), "");
    const fetchMock = jest.fn();
    const UUID = "11111111-2222-3333-4444-555555555555";

    const box = (xmin: number, ymin: number, xmax: number, ymax: number) => ({
        type: "Polygon",
        coordinates: [
            [
                [xmin, ymin],
                [xmax, ymin],
                [xmax, ymax],
                [xmin, ymax],
                [xmin, ymin]
            ]
        ]
    });
    const ckanOk = (result: Record<string, unknown>) =>
        fetchMock.mockResolvedValue({
            ok: true,
            status: 200,
            json: async () => ({ success: true, result })
        });
    const brazil = box(-73.31, -31.59, -29.75, 0.77);
    const post = (body: unknown, auth: string | null = bearer) => {
        const req = request(app).post("/regions");
        return (auth ? req.set("Authorization", auth) : req).send(body as object);
    };
    const bodyOf = () => insert.mock.calls[0][0];

    beforeEach(() => {
        insert.mockReset().mockResolvedValue(true);
        categoryOf.mockReset().mockResolvedValue("dataset_area");
        fetchMock.mockReset();
        (global as unknown as { fetch: unknown }).fetch = fetchMock;
    });

    it("reads the dataset as the caller, never with the service key", async () => {
        ckanOk({ id: UUID, spatial: JSON.stringify(brazil) });
        const response = await post({ kind: "dataset_area", dataset_id: "my data/set" });
        expect(response.status).toBe(200);
        const [url, init] = fetchMock.mock.calls[0];
        expect(url).toBe("https://ckan.test/api/3/action/package_show?id=my+data%2Fset");
        expect(init.headers.Authorization).toBe(bearer);
        expect(init.signal).toBeDefined();
        expect(JSON.stringify(fetchMock.mock.calls)).not.toContain("SERVICE-KEY");
    });

    it("does not call CKAN for a missing or forged token", async () => {
        const forged = `Bearer ${jwt.sign({ "tapis/username": "alice" }, "wrong-key", { algorithm: "HS256" })}`;
        expect((await post({ kind: "dataset_area", dataset_id: "d" }, null)).status).toBe(401);
        expect((await post({ kind: "dataset_area", dataset_id: "d" }, forged)).status).toBe(401);
        expect(fetchMock).not.toHaveBeenCalled();
        expect(insert).not.toHaveBeenCalled();
    });

    it.each([
        ["missing", undefined],
        ["empty", ""]
    ])("rejects a dataset_id that is %s", async (_label, dataset_id) => {
        const response = await post({ kind: "dataset_area", dataset_id });
        expect(response.status).toBe(422);
        expect(response.body.code).toBe("REGION_INVALID");
        expect(fetchMock).not.toHaveBeenCalled();
    });

    // The spec types dataset_id and kind, so the OpenAPI validator refuses these with 400
    // before the route's own check runs.
    it.each([
        ["a dataset_id that is not a string", { kind: "dataset_area", dataset_id: 5 }],
        ["a dataset_id that is too long", { kind: "dataset_area", dataset_id: "x".repeat(201) }],
        ["an unknown kind", { kind: "other", dataset_id: "d" }]
    ])("refuses %s with the validator's 400", async (_label, body) => {
        const response = await post(body);
        expect(response.status).toBe(400);
        expect(fetchMock).not.toHaveBeenCalled();
    });

    it.each([403, 404])("answers 404 when CKAN says %s and writes nothing", async (status) => {
        fetchMock.mockResolvedValue({ ok: false, status, json: async () => ({}) });
        const response = await post({ kind: "dataset_area", dataset_id: "d" });
        expect(response.status).toBe(404);
        expect(response.body.message).toBe("dataset not found or not visible to you");
        expect(insert).not.toHaveBeenCalled();
    });

    it("answers 401 when CKAN does not accept the caller's sign-in, and writes nothing", async () => {
        fetchMock.mockResolvedValue({ ok: false, status: 401, json: async () => ({}) });
        const response = await post({ kind: "dataset_area", dataset_id: "d" });
        expect(response.status).toBe(401);
        expect(response.body.message).toBe("The data catalog did not accept your sign-in");
        expect(insert).not.toHaveBeenCalled();
    });

    it("answers 404 when CKAN reports success false", async () => {
        fetchMock.mockResolvedValue({
            ok: true,
            status: 200,
            json: async () => ({ success: false, error: { message: "Not found" } })
        });
        const response = await post({ kind: "dataset_area", dataset_id: "d" });
        expect(response.status).toBe(404);
        expect(insert).not.toHaveBeenCalled();
    });

    it("answers a generic 500 for a CKAN 5xx or a network error", async () => {
        fetchMock.mockResolvedValue({ ok: false, status: 502, json: async () => ({}) });
        expect((await post({ kind: "dataset_area", dataset_id: "d" })).status).toBe(500);
        fetchMock.mockRejectedValue(new Error("connect ECONNREFUSED"));
        const response = await post({ kind: "dataset_area", dataset_id: "d" });
        expect(response.status).toBe(500);
        expect(response.body.code).toBe("REGION_WRITE_FAILED");
        expect(insert).not.toHaveBeenCalled();
    });

    it.each([
        ["missing", {}],
        ["unparseable", { spatial: "{not json" }],
        [
            "without positions",
            { spatial: JSON.stringify({ type: "GeometryCollection", geometries: [] }) }
        ],
        ["out of range", { spatial: JSON.stringify(box(-200, 0, 10, 10)) }],
        ["latitude out of range", { spatial: JSON.stringify(box(0, 0, 10, 95)) }]
    ])("answers 422 when the spatial extent is %s", async (_label, fields) => {
        ckanOk({ id: UUID, ...fields });
        const response = await post({ kind: "dataset_area", dataset_id: "d" });
        expect(response.status).toBe(422);
        expect(response.body.message).toBe("dataset has no spatial coverage");
        expect(insert).not.toHaveBeenCalled();
    });

    it("reads the extent from the spatial field as an object or string", async () => {
        ckanOk({ id: UUID, spatial: brazil });
        await post({ kind: "dataset_area", dataset_id: "d" });
        ckanOk({ id: UUID, spatial: JSON.stringify(brazil) });
        await post({ kind: "dataset_area", dataset_id: "d" });
        expect(insert.mock.calls[0][0].id).toBe(insert.mock.calls[1][0].id);
    });

    it("falls back to the spatial extra", async () => {
        ckanOk({
            id: UUID,
            extras: [
                { key: "other", value: "x" },
                { key: "spatial", value: JSON.stringify(brazil) }
            ]
        });
        const response = await post({ kind: "dataset_area", dataset_id: "d" });
        expect(response.status).toBe(200);
        expect(bodyOf().name).toBe(
            "Dataset area (W \u221273.31, S \u221231.59, E \u221229.75, N 0.77)"
        );
    });

    it("takes the box over every position of nested geometries", async () => {
        ckanOk({
            id: UUID,
            spatial: {
                type: "FeatureCollection",
                features: [
                    { type: "Feature", geometry: { type: "Point", coordinates: [10, 20] } },
                    {
                        type: "Feature",
                        geometry: {
                            type: "GeometryCollection",
                            geometries: [
                                {
                                    type: "MultiPoint",
                                    coordinates: [
                                        [12, 25],
                                        [8, 21]
                                    ]
                                }
                            ]
                        }
                    }
                ]
            }
        });
        await post({ kind: "dataset_area", dataset_id: "d" });
        expect(bodyOf().name).toBe("Dataset area (W 8.00, S 20.00, E 12.00, N 25.00)");
    });

    it("rounds outward to 0.01 without float error", async () => {
        ckanOk({ id: UUID, spatial: box(-73.311, -31.589, -29.751, 0.769) });
        await post({ kind: "dataset_area", dataset_id: "d" });
        expect(bodyOf().name).toBe(
            "Dataset area (W \u221273.32, S \u221231.59, E \u221229.75, N 0.77)"
        );
        const stored = JSON.parse(bodyOf().geometries.data[0].geometry);
        const xs = stored.coordinates[0].map(([x]: number[]) => x);
        expect(Math.min(...xs)).toBe(-73.32);
    });

    it("keeps values already on the 0.01 grid", async () => {
        ckanOk({ id: UUID, spatial: brazil });
        await post({ kind: "dataset_area", dataset_id: "d" });
        expect(bodyOf().name).toBe(
            "Dataset area (W \u221273.31, S \u221231.59, E \u221229.75, N 0.77)"
        );
    });

    it("widens a point to 0.01 degrees and clamps at the edge of the world", async () => {
        ckanOk({ id: UUID, spatial: { type: "Point", coordinates: [10, 20] } });
        await post({ kind: "dataset_area", dataset_id: "d" });
        expect(bodyOf().name).toBe("Dataset area (W 10.00, S 20.00, E 10.01, N 20.01)");
        insert.mockClear();
        ckanOk({ id: UUID, spatial: { type: "Point", coordinates: [180, 90] } });
        await post({ kind: "dataset_area", dataset_id: "d" });
        expect(bodyOf().name).toBe("Dataset area (W 179.99, S 89.99, E 180.00, N 90.00)");
    });

    it("accepts a 43 degree wide extent while a 43 degree AOI is still refused", async () => {
        ckanOk({ id: UUID, spatial: brazil });
        const area = await post({ kind: "dataset_area", dataset_id: "d" });
        expect(area.status).toBe(200);
        insert.mockClear();
        const aoi = await post({ name: "Brazil", geojson: brazil });
        expect(aoi.status).toBe(422);
        expect(aoi.body.message).toMatch(/too large/);
        expect(insert).not.toHaveBeenCalled();
    });

    it("gives a name and its UUID the same id, and an edited extent a new one", async () => {
        ckanOk({ id: UUID, spatial: brazil });
        const byName = await post({ kind: "dataset_area", dataset_id: "brazil-data" });
        const byUuid = await post({ kind: "dataset_area", dataset_id: UUID });
        expect(byName.body.region_id).toMatch(/^dataset-area-[0-9a-f]{16}$/);
        expect(byUuid.body.region_id).toBe(byName.body.region_id);
        ckanOk({ id: UUID, spatial: box(-73.31, -31.59, -29.75, 1.5) });
        const edited = await post({ kind: "dataset_area", dataset_id: UUID });
        expect(edited.body.region_id).not.toBe(byName.body.region_id);
    });

    it("sets category, parent and source on the server whatever the body sends", async () => {
        ckanOk({ id: UUID, title: "Secret title", spatial: brazil });
        const response = await post({
            kind: "dataset_area",
            dataset_id: "d",
            name: "Mine",
            geojson: box(0, 0, 1, 1),
            category_id: "curated_reference",
            parent_region_id: "texas"
        });
        expect(response.body).toEqual({ region_id: bodyOf().id, created: true });
        expect(bodyOf()).toMatchObject({
            category_id: "dataset_area",
            parent_region_id: null,
            source_dataset_id: UUID
        });
        expect(bodyOf().name).not.toContain("Secret");
        expect(bodyOf().name).not.toContain("Mine");
        const stored = JSON.parse(bodyOf().geometries.data[0].geometry);
        expect(stored.type).toBe("Polygon");
        expect(stored.coordinates[0]).toHaveLength(5);
        expect(JSON.stringify(stored)).toContain("-73.31");
    });

    it("reports created false for an existing area of the right category", async () => {
        ckanOk({ id: UUID, spatial: brazil });
        insert.mockResolvedValue(false);
        const response = await post({ kind: "dataset_area", dataset_id: "d" });
        expect(response.body.created).toBe(false);
    });

    it("answers a generic 409 when the id exists in another category", async () => {
        ckanOk({ id: UUID, spatial: brazil });
        insert.mockResolvedValue(false);
        categoryOf.mockResolvedValue("subsidence_aoi");
        const response = await post({ kind: "dataset_area", dataset_id: "d" });
        expect(response.status).toBe(409);
        expect(response.body.message).toBe("region id conflict");
        expect(JSON.stringify(response.body)).not.toContain("subsidence_aoi");
    });

    it("leaves the AOI path without kind unchanged and without source_dataset_id", async () => {
        const response = await post({
            name: "Waco",
            geojson: { type: "Polygon", coordinates: [square] }
        });
        expect(response.status).toBe(200);
        expect(response.body.region_id).toMatch(/^aoi-[0-9a-f]{16}$/);
        expect(bodyOf().category_id).toBe("subsidence_aoi");
        expect(bodyOf()).not.toHaveProperty("source_dataset_id");
        expect(fetchMock).not.toHaveBeenCalled();
        expect(categoryOf).not.toHaveBeenCalled();
    });
});
