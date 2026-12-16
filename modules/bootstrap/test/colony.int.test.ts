import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join as joinPath } from "node:path";
import { fileURLToPath } from "node:url";

import type {
    AllianceAnnouncementView,
    AllianceRewardsView,
    AllianceView,
    ColonyView,
    MarchView,
} from "@4x-engine/application";
import {
    claimQuestStep,
    parseContentPack,
    questStatuses,
    recordFact,
    SECONDS_PER_DAY,
    settle,
    type Receipt,
} from "@4x-engine/core";
import { connect, PgUnitOfWork, schema } from "@4x-engine/persistence";
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from "@testcontainers/postgresql";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { createApp } from "../src/app.js";
import { appConfigFromEnvironment } from "../src/config/environment.js";
import { FakeReceiptProvider } from "../src/receipt/fake-receipt-provider.js";
import { purchasesPath, startGooglePlayStub } from "./google-play-stub.js";

class FakeClock {
    t = Date.parse("2026-01-01T00:00:00Z");
    now() {
        return new Date(this.t);
    }
    advance(s: number) {
        this.t += s * 1000;
    }
}

// TEST_DATABASE_URL points at an existing (disposable) Postgres; otherwise a postgres:17 container is started.
let container: StartedPostgreSqlContainer | undefined;
let app: FastifyInstance;
let databaseUrl: string;
const clock = new FakeClock();

/**
 * The fixture's map is 20 × 20 tiles, 96 free blocks; this file founds more colonies than that,
 * so its app runs the fixture on a map this many tiles a side (2 more blocks each way).
 */
const MAP_SIZE = 22;

/** A copy of the fixture pack on a MAP_SIZE map. */
async function largerMapPack(): Promise<string> {
    const directory = await mkdtemp(joinPath(tmpdir(), "larger-map-pack-"));
    await cp(fileURLToPath(new URL("../../../content/fixture", import.meta.url)), directory, {
        recursive: true,
    });
    const mapPath = joinPath(directory, "map.json");
    const map = JSON.parse(await readFile(mapPath, "utf8"));
    await writeFile(mapPath, JSON.stringify({ ...map, width: MAP_SIZE, height: MAP_SIZE }));

    return directory;
}

beforeAll(async () => {
    let url = process.env.TEST_DATABASE_URL;
    if (!url) {
        container = await new PostgreSqlContainer("postgres:17-alpine").start();
        url = container.getConnectionUri();
    }
    const packDir = await largerMapPack();
    app = await createApp({
        databaseUrl: url,
        contentPackDir: packDir,
        authSecret: "test",
        clock,
        maintenanceToken: "maintenance",
        adminToken: "admin",
    });
    await rm(packDir, { recursive: true, force: true });
    databaseUrl = url;
    // Spawn state is shared by every colony and the clock restarts each run, so a reused test
    // database would replay the previous run's arrivals. Migrations have run by now.
    const { db, close } = connect(url);
    await db.delete(schema.spawnArrivals);
    await db.delete(schema.nodeArrivals);
    await close();
}, 120_000);

afterAll(async () => {
    await app?.close();
    await container?.stop();
});

async function signUp(api = app) {
    const res = await api.inject({
        method: "POST",
        url: "/accounts",
        payload: { name: `tester-${crypto.randomUUID()}` },
    });
    expect(res.statusCode).toBe(201);
    return { authorization: `Bearer ${res.json().token}` };
}

/** A new colony with 3 unit-a and a storehouse (marchSize 3), ready to march. */
async function armedColony() {
    const headers = await signUp();
    const founded = (await app.inject({ method: "POST", url: "/colonies", headers })).json();
    const id: string = founded.id;
    await app.inject({
        method: "POST",
        url: `/colonies/${id}/builds`,
        headers,
        payload: { buildingId: "storehouse" },
    });
    clock.advance(120);
    await app.inject({
        method: "POST",
        url: `/colonies/${id}/training`,
        headers,
        payload: { unitId: "unit-a", count: 3 },
    });
    clock.advance(90);
    const march = (payload: object) =>
        app.inject({ method: "POST", url: `/colonies/${id}/marches`, headers, payload });
    const get = async () =>
        (await app.inject({ method: "GET", url: `/colonies/${id}`, headers })).json();
    return { headers, id, position: founded.position, march, get };
}
const getMap = async (headers: object) =>
    (await app.inject({ method: "GET", url: "/map", headers })).json();
const spawn1 = async (headers: object) =>
    (await getMap(headers)).spawns.find((s: { id: string }) => s.id === "spawn-1");
type ReportJson = { id: string; type: string; at: string; read: boolean; payload: object };
const inbox = async (c: { id: string; headers: object }): Promise<Array<ReportJson>> =>
    (
        await app.inject({
            method: "GET",
            url: `/colonies/${c.id}/reports`,
            headers: c.headers,
        })
    ).json().reports;
const markRead = (c: { id: string; headers: object }, payload: object) =>
    app.inject({
        method: "POST",
        url: `/colonies/${c.id}/reports/read`,
        headers: c.headers,
        payload,
    });
const prune = (token = "maintenance") =>
    app.inject({
        method: "POST",
        url: "/maintenance/prune",
        headers: { authorization: `Bearer ${token}` },
    });
/** Calls one of a colony's alliance routes. */
const alliance = (c: { id: string; headers: object }, path: string, payload?: object) =>
    app.inject({
        method: "POST",
        url: `/colonies/${c.id}/alliance${path}`,
        headers: c.headers,
        ...(payload ? { payload } : {}),
    });
/** `colony` asks to join the alliance `leader` leads, and the leader approves. */
async function join(
    leader: { id: string; headers: object },
    colony: { id: string; headers: object },
    allianceId: string
) {
    await alliance(colony, "/request", { allianceId });
    const approved = await alliance(leader, "/approve", { colonyId: colony.id });
    expect(approved.statusCode).toBe(200);
    return approved;
}
/** Moves the clock to `iso`, or leaves it if that is already past. */
const advanceTo = (iso: string) => clock.advance(Math.max(0, (Date.parse(iso) - clock.t) / 1000));
type MarchArrival = Pick<MarchView, "id" | "arrivesAt">;
function compareMarchArrivals(left: MarchArrival, right: MarchArrival): number {
    return (
        Date.parse(left.arrivesAt) - Date.parse(right.arrivesAt) || (left.id < right.id ? -1 : 1)
    );
}
/** Waits out any depletion left by an earlier test. */
async function untilSpawn1Up(headers: object) {
    const s = await spawn1(headers);
    if (!s.up) {
        advanceTo(s.respawnsAt);
    }
}

describe("colony flow against Postgres", () => {
    it("founds, produces, builds and completes lazily", async () => {
        const headers = await signUp();
        const founded = await app.inject({ method: "POST", url: "/colonies", headers });
        expect(founded.statusCode).toBe(201);
        const id = founded.json().id;
        expect(founded.json().resources.alpha.amount).toBe(500);
        expect(founded.json().queueLimits).toEqual({ build: 1, training: 1, research: 1 });

        expect((await app.inject({ method: "POST", url: "/colonies", headers })).json().error).toBe(
            "COLONY_LIMIT_REACHED"
        );

        clock.advance(600);
        const read = await app.inject({ method: "GET", url: `/colonies/${id}`, headers });
        expect(read.json().resources.alpha.amount).toBe(560);

        const build = await app.inject({
            method: "POST",
            url: `/colonies/${id}/builds`,
            headers,
            payload: { buildingId: "alpha-producer" },
        });
        expect(build.statusCode).toBe(201);
        expect(build.json().resources.alpha.amount).toBe(460);
        expect(build.json().buildQueue).toMatchObject([{ targetLevel: 2 }]);

        const busy = await app.inject({
            method: "POST",
            url: `/colonies/${id}/builds`,
            headers,
            payload: { buildingId: "storehouse" },
        });
        expect(busy.statusCode).toBe(409);
        expect(busy.json().error).toBe("QUEUE_BUSY");

        clock.advance(120);
        const after = (await app.inject({ method: "GET", url: `/colonies/${id}`, headers })).json();
        expect(after.buildings["alpha-producer"]).toBe(2);
        expect(after.buildQueue).toEqual([]);
        expect(after.resources.alpha.amount).toBe(478);
        expect(after.resources.alpha.perHour).toBe(720);
    });

    it("rejects unmet prerequisites, then insufficient resources once they are met", async () => {
        const headers = await signUp();
        const id = (await app.inject({ method: "POST", url: "/colonies", headers })).json().id;
        const build = (buildingId: string) =>
            app.inject({
                method: "POST",
                url: `/colonies/${id}/builds`,
                headers,
                payload: { buildingId },
            });
        expect((await build("alpha-producer")).statusCode).toBe(201);
        clock.advance(60);
        // level 3 requires storehouse level 1
        const blocked = await build("alpha-producer");
        expect(blocked.statusCode).toBe(409);
        expect(blocked.json().error).toBe("PREREQUISITE_NOT_MET");

        expect((await build("storehouse")).statusCode).toBe(201); // alpha 406 -> 106
        clock.advance(120);
        // prerequisite met, but level 3 costs 400 alpha
        expect((await build("alpha-producer")).json().error).toBe("INSUFFICIENT_RESOURCES");
    });

    it("processes inputs into outputs and reports net rates", async () => {
        const headers = await signUp();
        const id = (await app.inject({ method: "POST", url: "/colonies", headers })).json().id;
        await app.inject({
            method: "POST",
            url: `/colonies/${id}/builds`,
            headers,
            payload: { buildingId: "processor" },
        });
        clock.advance(60 + 1000);
        const view = (await app.inject({ method: "GET", url: `/colonies/${id}`, headers })).json();
        expect(view.resources.alpha).toEqual({ amount: 206, cap: 1000, perHour: -720 });
        expect(view.resources.beta).toEqual({ amount: 400, cap: 1000, perHour: 720 });
    });

    it("serialises concurrent builds on one colony", async () => {
        const headers = await signUp();
        const id = (await app.inject({ method: "POST", url: "/colonies", headers })).json().id;
        const build = () =>
            app.inject({
                method: "POST",
                url: `/colonies/${id}/builds`,
                headers,
                payload: { buildingId: "alpha-producer" },
            });
        const results = await Promise.all([build(), build(), build()]);
        const outcomes = results.map((r) => (r.statusCode === 201 ? "OK" : r.json().error));
        // The row lock makes later requests see the first one's queue (not a version CONFLICT).
        expect(outcomes.toSorted((a, b) => a.localeCompare(b))).toEqual([
            "OK",
            "QUEUE_BUSY",
            "QUEUE_BUSY",
        ]);
        const after = (await app.inject({ method: "GET", url: `/colonies/${id}`, headers })).json();
        expect(after.resources.beta.amount).toBe(150); // cost deducted exactly once
    });

    it("trains units and completes them lazily", async () => {
        const headers = await signUp();
        const id = (await app.inject({ method: "POST", url: "/colonies", headers })).json().id;
        const train = (payload: object) =>
            app.inject({ method: "POST", url: `/colonies/${id}/training`, headers, payload });

        expect((await train({ unitId: "unit-a", count: 0 })).statusCode).toBe(400);
        expect((await train({ unitId: "nope", count: 1 })).json().error).toBe("UNKNOWN_UNIT");
        expect((await train({ unitId: "unit-a", count: 2 })).json().error).toBe(
            "TRAINING_BUILDING_NOT_BUILT"
        );

        await app.inject({
            method: "POST",
            url: `/colonies/${id}/builds`,
            headers,
            payload: { buildingId: "storehouse" },
        }); // alpha 500 -> 200
        clock.advance(120); // alpha 212
        const started = await train({ unitId: "unit-a", count: 2 });
        expect(started.statusCode).toBe(201);
        expect(started.json().resources.alpha.amount).toBe(112);
        expect(started.json().resources.beta.amount).toBe(160);
        expect(started.json().trainingQueue).toMatchObject([{ unitId: "unit-a", count: 2 }]);
        expect((await train({ unitId: "unit-a", count: 1 })).json().error).toBe("TRAINING_BUSY");

        clock.advance(60);
        const view = (await app.inject({ method: "GET", url: `/colonies/${id}`, headers })).json();
        expect(view.units).toEqual({ "unit-a": 2 });
        expect(view.trainingQueue).toEqual([]);
    });

    it("researches, completes lazily and shows its grant and the queue limits", async () => {
        const headers = await signUp();
        const id: string = (await app.inject({ method: "POST", url: "/colonies", headers })).json()
            .id;
        const research = (researchId: string) =>
            app.inject({
                method: "POST",
                url: `/colonies/${id}/research`,
                headers,
                payload: { researchId },
            });
        const get = async () =>
            (await app.inject({ method: "GET", url: `/colonies/${id}`, headers })).json();

        expect((await research("research-a")).json().error).toBe("PREREQUISITE_NOT_MET");
        expect((await research("nope")).statusCode).toBe(400);
        await app.inject({
            method: "POST",
            url: `/colonies/${id}/builds`,
            headers,
            payload: { buildingId: "storehouse" },
        }); // alpha 500 -> 200
        clock.advance(120); // alpha 212
        const before = await get();
        expect(before.queueLimits).toEqual({ build: 1, training: 1, research: 1 });
        expect(before.research).toEqual({});

        const started = await research("research-a");
        expect(started.statusCode).toBe(201);
        expect(started.json().resources.alpha.amount).toBe(112);
        expect(started.json().researchQueue).toMatchObject([
            { researchId: "research-a", targetLevel: 1 },
        ]);
        expect((await research("research-b")).json().error).toBe("RESEARCH_BUSY");

        clock.advance(59);
        expect((await get()).research).toEqual({});
        clock.advance(1);
        const done = await get();
        expect(done.research).toEqual({ "research-a": 1 });
        expect(done.researchQueue).toEqual([]);
        expect(done.marchLimit).toBe(before.marchLimit + 1);

        // research-b grants a second build and training queue.
        expect((await research("research-b")).statusCode).toBe(201);
        clock.advance(30);
        expect((await get()).queueLimits).toEqual({ build: 2, training: 2, research: 1 });
        const reports = await app.inject({
            method: "GET",
            url: `/colonies/${id}/reports`,
            headers,
        });
        expect(reports.json().reports).toEqual([]);
    });

    it("places colonies on distinct tiles inside the map", async () => {
        const a = await armedColony();
        const b = await armedColony();
        expect((await a.get()).size).toBe(2);
        // 2 × 2 bases on aligned blocks: distinct anchors never overlap.
        for (const p of [a.position, b.position]) {
            expect(p.x % 2).toBe(0);
            expect(p.y % 2).toBe(0);
            expect(p.x).toBeGreaterThanOrEqual(0);
            expect(p.x).toBeLessThan(MAP_SIZE - 1);
            expect(p.y).toBeGreaterThanOrEqual(0);
            expect(p.y).toBeLessThan(MAP_SIZE - 1);
        }
        expect(a.position).not.toEqual(b.position);
    });

    it("marches to a spawn, depletes it on a win and sees it respawn on the map", async () => {
        const { headers, position, march, get } = await armedColony();

        expect((await app.inject({ method: "GET", url: "/map" })).statusCode).toBe(401);
        const map = await getMap(headers);
        expect(map).toMatchObject({ width: MAP_SIZE, height: MAP_SIZE, colonySize: 2 });
        expect(map.spawns).toHaveLength(3);
        await untilSpawn1Up(headers);
        expect(await spawn1(headers)).toMatchObject({
            encounterId: "encounter-a",
            level: 1,
            x: 10,
            y: 10,
            up: true,
            respawnsAt: null,
        });

        expect((await march({ spawnId: "nope", army: { "unit-a": 1 } })).json().error).toBe(
            "UNKNOWN_SPAWN"
        );
        expect((await march({ spawnId: "spawn-1", army: { nope: 1 } })).json().error).toBe(
            "UNKNOWN_UNIT"
        );
        const zero = await march({ spawnId: "spawn-1", army: { "unit-a": 0 } });
        expect(zero.statusCode).toBe(400);
        expect(zero.json().error).toBe("INVALID_COUNT");
        expect((await march({ spawnId: "spawn-1" })).statusCode).toBe(400);
        const tooMany = await march({ spawnId: "spawn-1", army: { "unit-a": 4 } });
        expect(tooMany.statusCode).toBe(409);
        // The storehouse grants marchSize 3.
        expect(tooMany.json().error).toBe("MARCH_SIZE_EXCEEDED");
        const none = await march({ spawnId: "spawn-1", army: { "unit-c": 1 } });
        expect(none.statusCode).toBe(409);
        expect(none.json().error).toBe("INSUFFICIENT_UNITS");

        const sent = await march({ spawnId: "spawn-1", army: { "unit-a": 3 } });
        expect(sent.statusCode).toBe(201);
        expect(sent.json().units).toEqual({ "unit-a": 0 });
        expect(sent.json().marchLimit).toBe(1);
        expect(sent.json().marchSize).toBe(3);
        const m = sent.json().marches[0];
        expect(m).toMatchObject({
            spawnId: "spawn-1",
            encounterId: "encounter-a",
            level: 1,
            target: { x: 10, y: 10 },
            army: { "unit-a": 3 },
            phase: "outbound",
            result: null,
        });
        // One-way travel is the distance from the base's centre to the spawn × 10 s per tile.
        const leg = Math.ceil(Math.hypot(position.x + 0.5 - 10, position.y + 0.5 - 10) * 10);
        expect((Date.parse(m.arrivesAt) - Date.parse(m.startedAt)) / 1000).toBe(leg);
        expect((Date.parse(m.returnsAt) - Date.parse(m.arrivesAt)) / 1000).toBe(leg);
        const busy = await march({ spawnId: "spawn-1", army: { "unit-a": 1 } });
        expect(busy.json().error).toBe("MARCH_LIMIT_REACHED");

        expect((await spawn1(headers)).up).toBe(true);
        advanceTo(m.arrivesAt);
        const arrived = (await get()).marches[0];
        expect(arrived.phase).toBe("returning");
        expect(arrived.result).toMatchObject({ outcome: "fought", winner: "attacker" });
        const before = (await get()).resources.alpha.amount;
        const depleted = await spawn1(headers);
        expect(depleted.up).toBe(false);
        expect(Date.parse(depleted.respawnsAt)).toBe(Date.parse(m.arrivesAt) + 300_000);

        advanceTo(m.returnsAt);
        const home = await get();
        expect(home.marches[0].phase).toBe("done");
        expect(home.units["unit-a"]).toBe(3 - arrived.result.attackerLosses["unit-a"]);
        expect(home.resources.alpha.amount).toBeGreaterThanOrEqual(before + 300);
        expect(home.items).toEqual({ "crate-alpha": 1, "speedup-1m": 1 });
        const use = (itemId: string) =>
            app.inject({
                method: "POST",
                url: `/colonies/${home.id}/items/${itemId}/use`,
                headers,
                payload: {},
            });
        const used = await use("crate-alpha");
        expect(used.statusCode).toBe(200);
        expect(used.json().items).toEqual({ "crate-alpha": 0, "speedup-1m": 1 });
        expect((await use("crate-alpha")).json().error).toBe("INSUFFICIENT_ITEMS");
        expect((await use("nope")).statusCode).toBe(400);

        advanceTo(depleted.respawnsAt);
        expect(await spawn1(headers)).toMatchObject({ up: true, respawnsAt: null });
    });

    it("wins a speed-up and uses it to finish a build early", async () => {
        const { headers, id, march, get } = await armedColony();
        await untilSpawn1Up(headers);
        const m = (await march({ spawnId: "spawn-1", army: { "unit-a": 3 } })).json().marches[0];
        advanceTo(m.returnsAt);
        expect((await get()).items).toMatchObject({ "speedup-1m": 1 });

        // alpha-producer level 2 takes 60 s.
        const build = await app.inject({
            method: "POST",
            url: `/colonies/${id}/builds`,
            headers,
            payload: { buildingId: "alpha-producer" },
        });
        expect(build.json().buildQueue).toHaveLength(1);
        clock.advance(10);
        const use = (payload: object) =>
            app.inject({
                method: "POST",
                url: `/colonies/${id}/items/speedup-1m/use`,
                headers,
                payload,
            });
        expect((await use({})).json().error).toBe("INVALID_TARGET");
        const sped = await use({ target: { queue: "build", index: 0 } });
        expect(sped.statusCode).toBe(200);
        expect(sped.json().buildQueue).toEqual([]);
        expect(sped.json().buildings["alpha-producer"]).toBe(2);
        expect(sped.json().items["speedup-1m"]).toBe(0);
        expect((await get()).buildings["alpha-producer"]).toBe(2);
    });

    it("recalls a march so it never reaches its spawn", async () => {
        const { headers, id, march, get } = await armedColony();
        await untilSpawn1Up(headers);
        const m = (await march({ spawnId: "spawn-1", army: { "unit-a": 3 } })).json().marches[0];
        const recall = (marchId: string) =>
            app.inject({
                method: "POST",
                url: `/colonies/${id}/marches/${marchId}/recall`,
                headers,
            });
        expect((await recall("nope")).statusCode).toBe(404);

        clock.advance(5);
        const res = await recall(m.id);
        expect(res.statusCode).toBe(200);
        const back = res.json().marches[0];
        expect(back).toMatchObject({ phase: "returning", result: { outcome: "recalled" } });
        expect(Date.parse(back.returnsAt) - Date.parse(back.arrivesAt)).toBe(5_000);
        const again = await recall(m.id);
        expect(again.statusCode).toBe(409);
        expect(again.json().error).toBe("MARCH_NOT_RECALLABLE");

        advanceTo(back.returnsAt);
        expect((await get()).units).toEqual({ "unit-a": 3 });
        // Past the original arrival the spawn is still up: the arrival was deleted.
        advanceTo(m.arrivesAt);
        expect((await spawn1(headers)).up).toBe(true);
    });

    it("files reports for a fight and a no-target and marks them read", async () => {
        const a = await armedColony();
        const b = await armedColony();
        await untilSpawn1Up(a.headers);
        const ma = (await a.march({ spawnId: "spawn-1", army: { "unit-a": 3 } })).json().marches[0];
        const mb = (await b.march({ spawnId: "spawn-1", army: { "unit-a": 3 } })).json().marches[0];
        expect(await inbox(a)).toEqual([]);

        advanceTo(ma.returnsAt);
        advanceTo(mb.returnsAt);
        // Read well after the returns: `at` is the return, not the read.
        clock.advance(60);
        const types = [(await inbox(a))[0], (await inbox(b))[0]]
            .map((r) => r.type)
            .toSorted((x, y) => x.localeCompare(y));
        expect(types).toEqual(["march.fought", "march.no-target"]);
        const [ra] = await inbox(a);
        expect(ra).toMatchObject({ id: ma.id, at: ma.returnsAt, read: false });
        expect(ra.payload).toMatchObject({ marchId: ma.id, spawnId: "spawn-1", level: 1 });

        expect((await markRead(a, {})).statusCode).toBe(400);
        expect((await markRead(a, { ids: [ma.id] })).json().reports[0].read).toBe(true);
        expect((await inbox(a))[0].read).toBe(true);
        expect((await markRead(b, { all: true })).json().reports[0].read).toBe(true);
    });

    it("brings wounded home to a hospital and keeps them", async () => {
        const a = await armedColony();
        const build = await app.inject({
            method: "POST",
            url: `/colonies/${a.id}/builds`,
            headers: a.headers,
            payload: { buildingId: "hospital" },
        });
        expect(build.json()).toMatchObject({ buildQueue: [{ buildingId: "hospital" }] });
        clock.advance(60);
        expect(await a.get()).toMatchObject({ wounded: {}, hospitalCapacity: 10 });
        // spawn-2's 5 unit-a beat all 3: half the losses, rounded down, are wounded.
        const m = (await a.march({ spawnId: "spawn-2", army: { "unit-a": 3 } })).json().marches[0];
        advanceTo(m.returnsAt);
        const home = await a.get();
        expect(home.marches[0].result).toMatchObject({ winner: "defender" });
        expect(home.wounded).toEqual({ "unit-a": 1 });
        expect((await inbox(a))[0].payload).toMatchObject({ wounded: { "unit-a": 1 } });

        // Healing one unit-a takes half its 30 s and comes back lazily.
        const heal = (count: number) =>
            app.inject({
                method: "POST",
                url: `/colonies/${a.id}/heal`,
                headers: a.headers,
                payload: { unitId: "unit-a", count },
            });
        expect((await heal(2)).json().error).toBe("INSUFFICIENT_WOUNDED");
        const started = await heal(1);
        expect(started.statusCode).toBe(201);
        expect(started.json()).toMatchObject({ wounded: {}, healQueue: [{ count: 1 }] });
        expect((await heal(1)).json().error).toBe("HEAL_BUSY");
        clock.advance(15);
        const healed = await a.get();
        expect(healed.units["unit-a"] ?? 0).toBe((home.units["unit-a"] ?? 0) + 1);
        expect(healed.healQueue).toEqual([]);
    });

    it("lets only the first of two colonies to arrive fight a spawn", async () => {
        const a = await armedColony();
        const b = await armedColony();
        await untilSpawn1Up(a.headers);
        const ma = (await a.march({ spawnId: "spawn-1", army: { "unit-a": 3 } })).json<ColonyView>()
            .marches[0];
        const mb = (await b.march({ spawnId: "spawn-1", army: { "unit-a": 3 } })).json<ColonyView>()
            .marches[0];
        const aFirst = compareMarchArrivals(ma, mb) < 0;
        const [first, second] = aFirst ? [a, b] : [b, a];
        const [mSecond] = aFirst ? [mb] : [ma];

        // Read the later arrival first: it must still lose the race.
        advanceTo(mSecond.arrivesAt);
        expect((await second.get()).marches[0].result).toEqual({ outcome: "no-target" });
        expect((await first.get()).marches[0].result).toMatchObject({
            outcome: "fought",
            winner: "attacker",
        });

        advanceTo(mSecond.returnsAt);
        expect((await second.get()).units).toEqual({ "unit-a": 3 });
    });

    it("picks a role once, and its grants count", async () => {
        const headers = await signUp();
        const id = (await app.inject({ method: "POST", url: "/colonies", headers })).json().id;
        const choose = (roleId: string) =>
            app.inject({
                method: "POST",
                url: `/colonies/${id}/role`,
                headers,
                payload: { roleId },
            });
        const picked = await choose("role-a");
        expect(picked.json()).toMatchObject({ role: "role-a", marchLimit: 2 });
        expect((await choose("role-b")).json().error).toBe("ROLE_ALREADY_CHOSEN");
        expect((await choose("nope")).statusCode).toBe(400);
        const read = await app.inject({ method: "GET", url: `/colonies/${id}`, headers });
        expect(read.json().role).toBe("role-a");
    });

    it("saves formations per march slot", async () => {
        const c = await armedColony();
        const set = (slot: number, payload: object) =>
            app.inject({
                method: "PUT",
                url: `/colonies/${c.id}/formations/${slot}`,
                headers: c.headers,
                payload,
            });
        const saved = await set(0, { army: { "unit-a": 2 }, defends: true });
        expect(saved.statusCode).toBe(200);
        expect(saved.json().formations).toEqual([{ army: { "unit-a": 2 }, defends: true }]);
        expect((await set(1, { army: {}, defends: true })).json().error).toBe("UNKNOWN_FORMATION");
        expect((await c.get()).formations[0].defends).toBe(true);
    });

    it("attacks another colony: the garrison fights and loot comes home", async () => {
        const attacker = await armedColony();
        const defender = await armedColony();
        await app.inject({
            method: "PUT",
            url: `/colonies/${defender.id}/formations/0`,
            headers: defender.headers,
            payload: { army: { "unit-a": 1 }, defends: true },
        });
        const map = await getMap(attacker.headers);
        expect(map.colonies).toContainEqual(
            expect.objectContaining({ id: defender.id, ...defender.position })
        );
        const profileIdentity = (colonyId: string) => {
            const { name, avatar, allianceTag } = map.colonies.find(
                ({ id }: { id: string }) => id === colonyId
            ).profile;
            return { name, avatar, allianceTag };
        };

        const sent = await attacker.march({ colonyId: defender.id, army: { "unit-a": 3 } });
        expect(sent.statusCode).toBe(201);
        const m = sent.json().marches.at(-1);
        expect(m).toMatchObject({ targetColonyId: defender.id, spawnId: null });
        expect((await defender.get()).incoming).toEqual([
            { marchId: m.id, attackerColonyId: attacker.id, arrivesAt: m.arrivesAt },
        ]);
        const before = await defender.get();

        // The attacker reads first: its result comes from replaying the defender.
        advanceTo(m.arrivesAt);
        const result = (await attacker.get()).marches.at(-1).result;
        expect(result).toMatchObject({ outcome: "fought", winner: "attacker" });
        expect(result.defenderLosses).toEqual({ "unit-a": 1 });
        const survivors = 3 - (result.attackerLosses["unit-a"] ?? 0);
        const looted: Array<number> = Object.values(result.loot);
        expect(looted.reduce((x, y) => x + y, 0)).toBeLessThanOrEqual(survivors * 100);
        expect(looted.reduce((x, y) => x + y, 0)).toBeGreaterThan(0);

        const [attacked] = await inbox(defender);
        expect(attacked).toMatchObject({
            id: m.id,
            type: "colony.attacked",
            at: m.arrivesAt,
            payload: {
                attackerColonyId: attacker.id,
                result,
                lost: result.loot,
                profiles: { [attacker.id]: profileIdentity(attacker.id) },
            },
        });
        const hit = await defender.get();
        expect(hit.units).toEqual({ "unit-a": 2 });
        expect(hit.incoming).toEqual([]);
        expect(hit.resources.beta.amount).toBe(before.resources.beta.amount - result.loot.beta);

        advanceTo(m.returnsAt);
        const [fought] = await inbox(attacker);
        expect(fought).toMatchObject({
            type: "march.fought",
            payload: {
                targetColonyId: defender.id,
                result,
                reward: result.loot,
                profiles: { [defender.id]: profileIdentity(defender.id) },
            },
        });
        expect((await attacker.get()).units).toEqual({ "unit-a": survivors });
    });

    it("gathers at a node and carries the resources home", async () => {
        const c = await armedColony();
        const before = (await c.get()).resources.beta.amount;
        const sent = await c.march({ nodeId: "node-1", army: { "unit-a": 3 } });
        expect(sent.statusCode).toBe(201);
        const m = sent.json().marches.at(-1);
        expect(m.nodeId).toBe("node-1");
        expect((await c.march({ nodeId: "nope", army: { "unit-a": 1 } })).json().error).toBe(
            "UNKNOWN_NODE"
        );

        advanceTo(m.arrivesAt);
        clock.advance(10);
        const node = (await getMap(c.headers)).nodes.find((n: { id: string }) => n.id === "node-1");
        expect(node).toMatchObject({ resource: "beta", left: 300, occupiedBy: c.id });
        const gathering = (await c.get()).marches.find((x: { id: string }) => x.id === m.id);
        expect(gathering.phase).toBe("gathering");

        // Recalled after 10 s on the node: it brings home the 10 it has gathered.
        const recalled = await app.inject({
            method: "POST",
            url: `/colonies/${c.id}/marches/${m.id}/recall`,
            headers: c.headers,
        });
        expect(recalled.statusCode).toBe(200);
        const back = recalled.json().marches.find((x: { id: string }) => x.id === m.id);
        expect(back.result).toMatchObject({ outcome: "gathered", gathered: { beta: 10 } });
        expect((await getMap(c.headers)).nodes[0]).toMatchObject({ left: 290, occupiedBy: null });

        advanceTo(back.returnsAt);
        const home = await c.get();
        expect(home.resources.beta.amount).toBeGreaterThanOrEqual(before + 10);
        expect(home.units["unit-a"]).toBe(3);
        const report = (await inbox(c)).find((r) => r.id === m.id);
        expect(report).toMatchObject({ type: "march.gathered", payload: { reward: { beta: 10 } } });
    });

    it("files a march.attacked report when another colony's march fights a gatherer", async () => {
        const holder = await armedColony();
        const attacker = await armedColony();
        const sent = (await holder.march({ nodeId: "node-1", army: { "unit-a": 3 } })).json();
        const held = sent.marches.at(-1);
        advanceTo(held.arrivesAt);
        const hit = (await attacker.march({ nodeId: "node-1", army: { "unit-a": 3 } })).json();
        const m = hit.marches.at(-1);
        advanceTo(m.arrivesAt);

        const report = (await inbox(holder)).find((r) => r.id === m.id);
        expect(report).toMatchObject({
            type: "march.attacked",
            at: m.arrivesAt,
            payload: {
                marchId: held.id,
                attackerColonyId: attacker.id,
                nodeId: "node-1",
                result: { outcome: "fought" },
                profiles: {
                    [attacker.id]: {
                        name: expect.stringMatching(/^tester-/),
                        avatar: "default",
                        allianceTag: null,
                    },
                },
            },
        });
        // Read again: still one report, same content.
        const again = (await inbox(holder)).filter((r) => r.id === m.id);
        expect(again).toEqual([report]);
    });

    it("lets allies share a node, and fight again once one has left", async () => {
        const one = await armedColony();
        const two = await armedColony();
        const allianceId = (await alliance(one, "", { name: uniqueName("gatherers") })).json().id;
        await join(one, two, allianceId);
        const refused = await one.march({ colonyId: two.id, army: { "unit-a": 1 } });
        expect(refused.statusCode).toBe(409);
        expect(refused.json().error).toBe("ALLIED_TARGET");
        /** Both send 3 units to node-1 now; returns the ordered colonies and the second march. */
        const race = async () => {
            // Wait out anything an earlier march left on the node.
            clock.advance(3600);
            const oneSent = (
                await one.march({ nodeId: "node-1", army: { "unit-a": 3 } })
            ).json<ColonyView>();
            const twoSent = (
                await two.march({ nodeId: "node-1", army: { "unit-a": 3 } })
            ).json<ColonyView>();
            const [first, second] = [
                { colony: one, march: oneSent.marches.at(-1)! },
                { colony: two, march: twoSent.marches.at(-1)! },
            ].toSorted((left, right) => compareMarchArrivals(left.march, right.march));
            // 3 units gather for 300 s, longer than any trip on the map, so the first is there.
            advanceTo(second.march.arrivesAt);
            return { first: first.colony, second: second.colony, march: second.march };
        };

        const allied = await race();
        const shared = (await allied.second.get()).marches.find(
            (m: { id: string }) => m.id === allied.march.id
        );
        expect(shared.result).toEqual({ outcome: "occupied" });
        expect((await inbox(allied.first)).some((r) => r.type === "march.attacked")).toBe(false);

        // Left at the very moment the second march arrived, which a read has already replayed as
        // allied: that result must stand.
        await alliance(two, "/leave");
        expect(
            (await allied.second.get()).marches.find(
                (m: { id: string }) => m.id === allied.march.id
            ).result
        ).toEqual({ outcome: "occupied" });
        const apart = await race();
        const report = (await inbox(apart.first)).find((r) => r.id === apart.march.id);
        expect(report).toMatchObject({
            type: "march.attacked",
            payload: { attackerColonyId: apart.second.id },
        });
    });

    it("turns an attack into no-target when the attacker joins the defender's alliance", async () => {
        const defender = await armedColony();
        const attacker = await armedColony();
        const allianceId = (await alliance(defender, "", { name: uniqueName("truce") })).json().id;
        const sent = (await attacker.march({ colonyId: defender.id, army: { "unit-a": 3 } }))
            .json()
            .marches.at(-1);
        clock.advance(1);
        await join(defender, attacker, allianceId);
        advanceTo(sent.returnsAt);
        const back = (await attacker.get()).marches.find((m: { id: string }) => m.id === sent.id);
        expect(back.result).toEqual({ outcome: "no-target" });
        const report = (await inbox(defender)).find((r) => r.id === sent.id);
        expect(report).toMatchObject({
            type: "colony.attacked",
            payload: { result: { outcome: "no-target" }, lost: {} },
        });
    });

    it("prunes arrival rows nobody can need again, and keeps the rest", async () => {
        expect((await prune("wrong")).statusCode).toBe(401);
        const { db, close } = connect(databaseUrl);
        const rowsOf = async (...ids: Array<string>) =>
            (await db.select().from(schema.spawnArrivals)).filter((r) => ids.includes(r.marchId));

        // spawn-2's 5 unit-a beat 3, so it stays up and every arrival can be cut at the next.
        const a = await armedColony();
        const b = await armedColony();
        const ma = (await a.march({ spawnId: "spawn-2", army: { "unit-a": 3 } })).json().marches[0];
        advanceTo(ma.returnsAt);
        clock.advance(1);
        const mb = (await b.march({ spawnId: "spawn-2", army: { "unit-a": 3 } })).json().marches[0];
        // a saves its result; b's player never comes back.
        await inbox(a);
        clock.advance(25 * 3600);
        const res = await prune();
        expect(res.statusCode).toBe(200);
        expect(res.json().spawnArrivals).toBeGreaterThanOrEqual(1);
        // b1 is the latest arrival, where the cut falls, so its row stays.
        expect((await rowsOf(ma.id, mb.id)).map((r) => r.marchId)).toEqual([mb.id]);
        // The prune settled and saved b for its absent player, so b1 no longer holds rows back.
        expect(res.json().settledColonies).toBeGreaterThanOrEqual(1);
        const [saved] = (await db.select().from(schema.marches)).filter((m) => m.id === mb.id);
        expect(saved.result).toMatchObject({ outcome: "fought" });
        // Every attack left is still needed by one side.
        expect(res.json()).toMatchObject({
            colonyAttacks: expect.any(Number),
            nodeArrivals: expect.any(Number),
            memberships: expect.any(Number),
        });
        const marches = await db.select().from(schema.marches);
        for (const row of await db.select().from(schema.colonyAttacks)) {
            const m = marches.find((x) => x.id === row.marchId);
            expect(row.result === null || (m !== undefined && m.result === null)).toBe(true);
        }

        // b's player sees the same result when they do come back.
        expect((await b.get()).marches[0].result).toMatchObject({ outcome: "fought" });
        await close();
    });

    it("runs a prune step only once no request is part-way through", async () => {
        const { db, close } = connect(databaseUrl);
        const uow = new PgUnitOfWork(db);
        const log: Array<string> = [];
        let finish!: () => void;
        const held = new Promise<void>((resolve) => (finish = resolve));
        let started!: () => void;
        const inside = new Promise<void>((resolve) => (started = resolve));
        const request = uow.run(async () => {
            started();
            await held;
            log.push("request");
        });
        await inside;
        const alone = uow.runAlone(async () => {
            log.push("prune");
        });
        // The prune is queued behind the request, and stays there until it ends.
        await new Promise((r) => setTimeout(r, 200));
        expect(log).toEqual([]);
        finish();
        await Promise.all([request, alone]);
        expect(log).toEqual(["request", "prune"]);
        await close();
    });

    it("requires auth and hides other accounts' colonies", async () => {
        const owner = await signUp();
        const id = (await app.inject({ method: "POST", url: "/colonies", headers: owner })).json()
            .id;
        expect((await app.inject({ method: "GET", url: `/colonies/${id}` })).statusCode).toBe(401);
        const other = await signUp();
        expect(
            (await app.inject({ method: "GET", url: `/colonies/${id}`, headers: other })).statusCode
        ).toBe(404);
    });
});

/** `base` with a random suffix: alliance names are unique, and a test database may be reused. */
const uniqueName = (prefix: string) => `${prefix}-${crypto.randomUUID().slice(0, 8)}`;

/** The fixture pack's allianceCooldownSeconds. */
const COOLDOWN_SECONDS = 172_800;

/** A new colony with helpers to call its alliance routes. */
async function member(api = app) {
    const headers = await signUp(api);
    const id: string = (await api.inject({ method: "POST", url: "/colonies", headers })).json().id;
    const post = (path: string, payload?: object) =>
        api.inject({
            method: "POST",
            url: `/colonies/${id}/alliance${path}`,
            headers,
            ...(payload ? { payload } : {}),
        });
    return { id, headers, post };
}

function rewards(colony: Awaited<ReturnType<typeof member>>, after?: string) {
    return app.inject({
        method: "GET",
        url: `/colonies/${colony.id}/alliance/rewards`,
        headers: colony.headers,
        query: after ? { after } : undefined,
    });
}

type AnnouncementFeed = { announcements: Array<AllianceAnnouncementView>; next: string | null };

function announcements(colony: Awaited<ReturnType<typeof member>>, after?: string) {
    return app.inject({
        method: "GET",
        url: `/colonies/${colony.id}/alliance/announcements`,
        headers: colony.headers,
        query: after ? { after } : undefined,
    });
}

function announcementTexts({ announcements: posts }: AnnouncementFeed) {
    return posts.map(({ text }) => text);
}

function newestThrough(highest: number, lowest: number) {
    return Array.from(
        { length: highest - lowest + 1 },
        (_value, index) => `Post ${highest - index}`
    );
}

function payoutId({ stintId, interval }: AllianceRewardsView["rewards"][number]) {
    return { stintId, interval };
}

function colonyView({ id, headers }: Awaited<ReturnType<typeof member>>) {
    return app.inject({ method: "GET", url: `/colonies/${id}`, headers });
}

describe("alliances against Postgres", () => {
    it("creates, joins, kicks, hands over and disbands", async () => {
        const a = await member();
        const b = await member();
        const c = await member();
        const created = await a.post("", { name: uniqueName("first") });
        expect(created.statusCode).toBe(201);
        const allianceId: string = created.json().id;
        expect((await a.post("", { name: uniqueName("again") })).json().error).toBe(
            "ALREADY_IN_ALLIANCE"
        );

        // Joins a moment apart, so join order is plain.
        clock.advance(1);
        await join(a, b, allianceId);
        clock.advance(1);
        const joined = (await join(a, c, allianceId)).json();
        expect(joined.members.map((m: { colonyId: string }) => m.colonyId)).toEqual([
            a.id,
            b.id,
            c.id,
        ]);
        const mine = await app.inject({
            method: "GET",
            url: `/colonies/${b.id}/alliance`,
            headers: b.headers,
        });
        expect(mine.json().alliance.leaderColonyId).toBe(a.id);

        expect((await b.post("/kick", { colonyId: c.id })).json().error).toBe("NOT_PERMITTED");
        expect((await a.post("/kick", { colonyId: c.id })).json().members).toHaveLength(2);

        expect((await a.post("/leave")).json()).toEqual({ alliance: null, request: null });
        const after = await app.inject({
            method: "GET",
            url: `/alliances/${allianceId}`,
            headers: b.headers,
        });
        expect(after.json().leaderColonyId).toBe(b.id);
        expect((await a.post("/leave")).json().error).toBe("NOT_IN_ALLIANCE");

        await b.post("/leave");
        const gone = await app.inject({
            method: "GET",
            url: `/alliances/${allianceId}`,
            headers: b.headers,
        });
        expect(gone.statusCode).toBe(404);
        // A disbanded alliance frees its members to found or join another, after the cooldown.
        clock.advance(COOLDOWN_SECONDS);
        expect((await b.post("", { name: uniqueName("second") })).statusCode).toBe(201);
    });

    it("holds a colony out of alliances for the cooldown, through a prune", async () => {
        const a = await member();
        const b = await member();
        const kicked = await member();
        const allianceId: string = (await a.post("", { name: uniqueName("cool") })).json().id;
        await kicked.post("/request", { allianceId });
        await a.post("/approve", { colonyId: kicked.id });
        await a.post("/kick", { colonyId: kicked.id });
        await a.post("/leave");
        const leftAt = clock.t;

        // Past the prune margin but inside the cooldown: the stints it rests on stay.
        clock.advance((COOLDOWN_SECONDS * 3) / 4);
        expect((await prune()).statusCode).toBe(200);
        expect((await a.post("", { name: uniqueName("again") })).json().error).toBe(
            "ALLIANCE_COOLDOWN"
        );
        const other: string = (await b.post("", { name: uniqueName("other") })).json().id;
        expect((await kicked.post("/request", { allianceId: other })).json().error).toBe(
            "ALLIANCE_COOLDOWN"
        );

        clock.t = leftAt + COOLDOWN_SECONDS * 1000 - 1000;
        expect((await a.post("", { name: uniqueName("again") })).json().error).toBe(
            "ALLIANCE_COOLDOWN"
        );
        clock.advance(1);
        expect((await a.post("", { name: uniqueName("again") })).statusCode).toBe(201);
        expect((await kicked.post("/request", { allianceId: other })).statusCode).toBe(200);
    });

    it("admits a colony only through a request the leader approves", async () => {
        const a = await member();
        const b = await member();
        const c = await member();
        const allianceId: string = (await a.post("", { name: uniqueName("gated") })).json().id;
        const list = (who: typeof a) =>
            app.inject({
                method: "GET",
                url: `/colonies/${who.id}/alliance/requests`,
                headers: who.headers,
            });

        expect((await b.post("/join", { allianceId })).statusCode).toBe(404);
        expect((await b.post("/approve", { colonyId: c.id })).json().error).toBe("NOT_IN_ALLIANCE");
        expect((await a.post("/request", { allianceId })).json().error).toBe("ALREADY_IN_ALLIANCE");
        const asked = await b.post("/request", { allianceId });
        expect(asked.json()).toMatchObject({ colonyId: b.id, allianceId });
        // A moment apart, so request order is plain.
        clock.advance(1);
        await c.post("/request", { allianceId });
        const mine = await app.inject({
            method: "GET",
            url: `/colonies/${b.id}/alliance`,
            headers: b.headers,
        });
        expect(mine.json()).toMatchObject({ alliance: null, request: { allianceId } });
        expect(
            (await list(a)).json().requests.map((r: { colonyId: string }) => r.colonyId)
        ).toEqual([b.id, c.id]);

        // Rejected and cancelled requests are gone; approving one then fails.
        expect((await a.post("/reject", { colonyId: c.id })).json().requests).toHaveLength(1);
        expect((await a.post("/approve", { colonyId: c.id })).json().error).toBe("UNKNOWN_REQUEST");
        const cancel = await app.inject({
            method: "DELETE",
            url: `/colonies/${b.id}/alliance/request`,
            headers: b.headers,
        });
        expect(cancel.json()).toEqual({ alliance: null, request: null });
        expect((await a.post("/approve", { colonyId: b.id })).statusCode).toBe(404);

        // Approval admits; the member's request is gone and only the leader can approve.
        await b.post("/request", { allianceId });
        await c.post("/request", { allianceId });
        expect((await a.post("/approve", { colonyId: b.id })).json().members).toHaveLength(2);
        expect((await b.post("/approve", { colonyId: c.id })).json().error).toBe("NOT_PERMITTED");
        expect(
            (await list(b)).json().requests.map((r: { colonyId: string }) => r.colonyId)
        ).toEqual([c.id]);

        // Founding an alliance clears a request, and disbanding clears requests to it.
        const d = await member();
        await d.post("/request", { allianceId });
        await d.post("", { name: uniqueName("own") });
        expect((await list(a)).json().requests).toHaveLength(1);
        await b.post("/leave");
        await a.post("/leave");
        const stale = await app.inject({
            method: "GET",
            url: `/colonies/${c.id}/alliance`,
            headers: c.headers,
        });
        expect(stale.json()).toEqual({ alliance: null, request: null });
    });

    it("lets ranks the pack grants kick and approve, and only the leader rank members", async () => {
        const a = await member();
        const b = await member();
        const c = await member();
        const d = await member();
        const allianceId: string = (await a.post("", { name: uniqueName("ranked") })).json().id;
        clock.advance(1);
        await join(a, b, allianceId);
        clock.advance(1);
        const joined = (await join(a, c, allianceId)).json();
        expect(joined.members.map((m: { rankId: string | null }) => m.rankId)).toEqual([
            null,
            "rank-1",
            "rank-1",
        ]);

        // A lowest-rank member can't approve, kick or rank anyone.
        await d.post("/request", { allianceId });
        expect((await b.post("/approve", { colonyId: d.id })).json().error).toBe("NOT_PERMITTED");
        expect((await b.post("/kick", { colonyId: c.id })).json().error).toBe("NOT_PERMITTED");
        expect((await b.post("/rank", { colonyId: c.id, rankId: "rank-2" })).json().error).toBe(
            "NOT_PERMITTED"
        );

        // Promoted, it approves and kicks lower ranks, but never the leader; the rank is capped.
        expect((await a.post("/rank", { colonyId: b.id, rankId: "rank-2" })).statusCode).toBe(200);
        expect((await a.post("/rank", { colonyId: c.id, rankId: "rank-2" })).json().error).toBe(
            "RANK_FULL"
        );
        expect((await a.post("/rank", { colonyId: c.id, rankId: "nope" })).statusCode).toBe(400);
        expect((await b.post("/approve", { colonyId: d.id })).json().members).toHaveLength(4);
        expect((await b.post("/kick", { colonyId: a.id })).json().error).toBe("NOT_PERMITTED");
        expect((await b.post("/kick", { colonyId: d.id })).json().members).toHaveLength(3);

        // Titles need the minimum rank and are seat-capped; both are stored.
        expect((await a.post("/title", { colonyId: c.id, titleId: "seat" })).json().error).toBe(
            "RANK_TOO_LOW"
        );
        expect((await a.post("/title", { colonyId: b.id, titleId: "seat" })).statusCode).toBe(200);
        const read = await app.inject({
            method: "GET",
            url: `/alliances/${allianceId}`,
            headers: c.headers,
        });
        expect(read.json().members[1]).toMatchObject({ rankId: "rank-2", titleId: "seat" });

        // The leader leaving hands over to the highest rank, not the longest-standing.
        clock.advance(1);
        await a.post("/leave");
        const after = await app.inject({
            method: "GET",
            url: `/alliances/${allianceId}`,
            headers: c.headers,
        });
        expect(after.json().leaderColonyId).toBe(b.id);
        expect(after.json().members[0]).toMatchObject({ rankId: null, titleId: null });
    });

    it("lets the leader describe, hand over and disband, which starts every cooldown", async () => {
        const a = await member();
        const b = await member();
        const allianceId: string = (await a.post("", { name: uniqueName("controlled") })).json().id;
        clock.advance(1);
        await join(a, b, allianceId);
        const setDescription = (who: typeof a, description: string) =>
            app.inject({
                method: "PUT",
                url: `/colonies/${who.id}/alliance/description`,
                headers: who.headers,
                payload: { description },
            });

        expect((await setDescription(a, "hello")).json().description).toBe("hello");
        expect((await setDescription(b, "mine")).json().error).toBe("NOT_PERMITTED");
        expect((await setDescription(a, "x".repeat(501))).json().error).toBe(
            "DESCRIPTION_TOO_LONG"
        );

        expect((await b.post("/leader", { colonyId: a.id })).json().error).toBe("NOT_PERMITTED");
        const handed = (await a.post("/leader", { colonyId: b.id })).json();
        expect(handed).toMatchObject({ leaderColonyId: b.id, description: "hello" });
        expect(handed.members[0].rankId).toBe("rank-1");

        await a.post("/request", { allianceId });
        expect((await a.post("/disband")).json().error).toBe("NOT_PERMITTED");
        expect((await b.post("/disband")).json()).toEqual({ alliance: null, request: null });
        const gone = await app.inject({
            method: "GET",
            url: `/alliances/${allianceId}`,
            headers: a.headers,
        });
        expect(gone.statusCode).toBe(404);
        expect((await a.post("", { name: uniqueName("next") })).json().error).toBe(
            "ALLIANCE_COOLDOWN"
        );
        expect((await b.post("", { name: uniqueName("next") })).json().error).toBe(
            "ALLIANCE_COOLDOWN"
        );
    });
});

describe("alliance rewards against Postgres", () => {
    it("lists independent seats and credits a single payout once, then claims the rest after leaving", async () => {
        const leader = await member();
        const holder = await member();
        const allianceId: string = (await leader.post("", { name: uniqueName("rewards") })).json()
            .id;
        await join(leader, holder, allianceId);

        clock.advance(5);
        const promotedAt = clock.t;
        const promote = () => leader.post("/rank", { colonyId: holder.id, rankId: "rank-2" });
        const title = () => leader.post("/title", { colonyId: holder.id, titleId: "seat" });
        expect((await promote()).statusCode).toBe(200);
        clock.advance(2);
        expect((await title()).statusCode).toBe(200);
        clock.advance(5);
        expect((await promote()).statusCode).toBe(200);
        expect((await title()).statusCode).toBe(200);
        clock.advance(7);

        const before = (await colonyView(holder)).json();
        const list = (await rewards(holder)).json<AllianceRewardsView>();
        expect(
            list.rewards.map(({ kind, interval, earnedAt }) => [
                kind,
                interval,
                Date.parse(earnedAt),
            ])
        ).toEqual([
            ["title", 1, promotedAt + 8000],
            ["rank", 1, promotedAt + 10000],
            ["title", 2, promotedAt + 14000],
        ]);
        expect((await rewards(leader)).json()).toEqual({ rewards: [], next: null });
        expect((await colonyView(holder)).json().items).toEqual(before.items);
        expect((await colonyView(holder)).json().resources).toEqual(before.resources);
        expect((await rewards({ ...holder, headers: leader.headers })).statusCode).toBe(404);
        expect((await leader.post("/rewards/claim", payoutId(list.rewards[2]))).json().error).toBe(
            "UNKNOWN_ALLIANCE_REWARD"
        );
        expect(
            (await holder.post("/rewards/claim", { all: true, ...payoutId(list.rewards[2]) }))
                .statusCode
        ).toBe(400);

        const claimOne = () => holder.post("/rewards/claim", payoutId(list.rewards[2]));
        const concurrent = await Promise.all([claimOne(), claimOne()]);
        expect(
            concurrent.map(({ statusCode }) => statusCode).toSorted((left, right) => left - right)
        ).toEqual([200, 404]);
        expect(concurrent.find(({ statusCode }) => statusCode === 200)?.json()).toEqual({
            resources: {},
            items: { "crate-alpha": 1 },
        });

        const demoted = await leader.post("/rank", { colonyId: holder.id, rankId: "rank-1" });
        const members = demoted.json<AllianceView>().members;
        expect(members.find(({ colonyId }) => colonyId === holder.id)).toMatchObject({
            rankId: "rank-1",
            titleId: null,
        });
        clock.advance(11);
        expect((await holder.post("/leave")).statusCode).toBe(200);
        clock.advance(10);
        expect((await prune()).statusCode).toBe(200);
        const balance = (await colonyView(holder)).json();
        const claimAll = () => holder.post("/rewards/claim", { all: true });
        expect((await claimAll()).json()).toEqual({
            resources: { alpha: 18 },
            items: { "crate-alpha": 1 },
        });
        expect((await claimAll()).json()).toEqual({ resources: {}, items: {} });
        expect((await rewards(holder)).json()).toEqual({ rewards: [], next: null });
        expect((await colonyView(holder)).json()).toMatchObject({
            resources: { alpha: { amount: Number(balance.resources.alpha.amount) + 18 } },
            items: { "crate-alpha": Number(before.items["crate-alpha"] ?? 0) + 2 },
        });
    });

    it("pages unexpired payouts, closes seats on succession and prunes them apart from memberships", async () => {
        const leader = await member();
        const holder = await member();
        const allianceId: string = (await leader.post("", { name: uniqueName("expiry") })).json()
            .id;
        await join(leader, holder, allianceId);
        expect(
            (await leader.post("/rank", { colonyId: holder.id, rankId: "rank-2" })).statusCode
        ).toBe(200);
        expect(
            (await leader.post("/title", { colonyId: holder.id, titleId: "seat" })).statusCode
        ).toBe(200);

        clock.advance(10);
        const early = (await rewards(holder))
            .json<AllianceRewardsView>()
            .rewards.find(({ kind }) => kind === "rank")!;
        expect(early.interval).toBe(1);
        clock.advance(300);
        expect((await holder.post("/rewards/claim", payoutId(early))).json().error).toBe(
            "UNKNOWN_ALLIANCE_REWARD"
        );

        const first = (await rewards(holder)).json<AllianceRewardsView>();
        expect(first.rewards).toHaveLength(50);
        expect(first.next).toEqual(expect.any(String));
        const second = (await rewards(holder, first.next)).json<AllianceRewardsView>();
        expect(second.next).toBeNull();
        const listed = [...first.rewards, ...second.rewards];
        expect(listed).toHaveLength(80);
        expect(new Set(listed.map(({ stintId, interval }) => `${stintId}:${interval}`)).size).toBe(
            80
        );
        expect(listed.every(({ expiresAt }) => Date.parse(expiresAt) > clock.t)).toBe(true);

        expect((await leader.post("/leader", { colonyId: holder.id })).statusCode).toBe(200);
        clock.advance(10);
        expect((await holder.post("/rewards/claim", { all: true })).json()).toEqual({
            resources: { alpha: 319 },
            items: { "crate-alpha": 48 },
        });
        expect((await holder.post("/disband")).statusCode).toBe(200);
        expect((await leader.post("/rewards/claim", { all: true })).json()).toEqual({
            resources: { alpha: 11 },
            items: {},
        });

        const roleRows = async () => {
            const { db, close } = connect(databaseUrl);
            try {
                return await new PgUnitOfWork(db).run((repositories) =>
                    repositories.alliances.roleStints(leader.id, new Date(0))
                );
            } finally {
                await close();
            }
        };
        clock.advance(299);
        expect((await prune()).statusCode).toBe(200);
        expect(await roleRows()).toHaveLength(1);
        clock.advance(1);
        expect((await prune()).json().roleStints).toBeGreaterThanOrEqual(1);
        expect(await roleRows()).toEqual([]);
        expect((await leader.post("", { name: uniqueName("still cooling") })).json().error).toBe(
            "ALLIANCE_COOLDOWN"
        );
    });
});

describe("alliance announcements against Postgres", () => {
    it("limits access to current members and posting to the leader or a granted rank", async () => {
        const leader = await member();
        const reader = await member();
        const founded = await leader.post("", { name: uniqueName("announcers") });
        expect(founded.statusCode).toBe(201);
        const allianceId: string = founded.json().id;
        expect((await announcements(leader)).json()).toEqual({ announcements: [], next: null });
        expect((await announcements({ ...leader, headers: {} })).statusCode).toBe(401);
        expect((await announcements({ ...leader, headers: reader.headers })).statusCode).toBe(404);
        expect(
            (
                await app.inject({
                    method: "POST",
                    url: `/colonies/${leader.id}/alliance/announcements`,
                    headers: reader.headers,
                    payload: { text: "Not my colony" },
                })
            ).statusCode
        ).toBe(404);

        const first = await leader.post("/announcements", { text: "  <notice>  " });
        expect(first.statusCode).toBe(201);
        const notice = first.json<AllianceAnnouncementView>();
        expect(notice).toMatchObject({
            allianceId,
            authorColonyId: leader.id,
            postedAt: clock.now().toISOString(),
            text: "<notice>",
        });

        clock.advance(1);
        expect((await reader.post("/request", { allianceId })).statusCode).toBe(200);
        expect((await announcements(reader)).json().error).toBe("NOT_IN_ALLIANCE");
        expect((await reader.post("/announcements", { text: "Pending" })).json().error).toBe(
            "NOT_IN_ALLIANCE"
        );
        expect((await leader.post("/approve", { colonyId: reader.id })).statusCode).toBe(200);
        expect((await announcements(reader)).json()).toEqual({
            announcements: [notice],
            next: null,
        });
        expect((await reader.post("/announcements", { text: "No permission" })).json().error).toBe(
            "NOT_PERMITTED"
        );

        expect(
            (await leader.post("/rank", { colonyId: reader.id, rankId: "rank-2" })).statusCode
        ).toBe(200);
        clock.advance(58);
        const tooSoon = await reader.post("/announcements", { text: "Too soon" });
        expect(tooSoon.statusCode).toBe(429);
        expect(tooSoon.json().error).toBe("ANNOUNCEMENT_RATE_LIMITED");
        clock.advance(1);
        const delegated = await reader.post("/announcements", { text: "Allowed" });
        expect(delegated.statusCode).toBe(201);
        expect(delegated.json().authorColonyId).toBe(reader.id);

        clock.advance(60);
        const simultaneous = await Promise.all([
            leader.post("/announcements", { text: "Leader notice" }),
            reader.post("/announcements", { text: "Rank notice" }),
        ]);
        expect(simultaneous.map((response) => response.statusCode)).toEqual(
            expect.arrayContaining([201, 429])
        );

        expect(
            (await leader.post("/rank", { colonyId: reader.id, rankId: "rank-1" })).statusCode
        ).toBe(200);
        clock.advance(60);
        expect((await reader.post("/announcements", { text: "Demoted" })).json().error).toBe(
            "NOT_PERMITTED"
        );
        expect((await leader.post("/kick", { colonyId: reader.id })).statusCode).toBe(200);
        expect((await announcements(reader)).json().error).toBe("NOT_IN_ALLIANCE");
        expect((await reader.post("/announcements", { text: "Kicked" })).json().error).toBe(
            "NOT_IN_ALLIANCE"
        );
        const retained = (await announcements(leader)).json<AnnouncementFeed>();
        expect(retained.announcements).toContainEqual(delegated.json());
    });

    it("pages newest first, trims only its feed, and deletes it on disband", async () => {
        const leader = await member();
        const otherLeader = await member();
        const allianceId: string = (
            await leader.post("", { name: uniqueName("active feed") })
        ).json().id;
        expect((await otherLeader.post("", { name: uniqueName("other feed") })).statusCode).toBe(
            201
        );
        const otherPost = await otherLeader.post("/announcements", { text: "Other alliance" });
        expect(otherPost.statusCode).toBe(201);

        const post = (number: number) => leader.post("/announcements", { text: `Post ${number}` });
        for (let number = 1; number <= 50; number += 1) {
            expect((await post(number)).statusCode).toBe(201);
            clock.advance(60);
        }
        clock.advance(COOLDOWN_SECONDS + 1);
        const first = (await announcements(leader)).json<AnnouncementFeed>();
        expect(announcementTexts(first)).toEqual(newestThrough(50, 31));
        expect(first.next).not.toBeNull();

        expect((await post(51)).statusCode).toBe(201);
        const second = (await announcements(leader, first.next!)).json<AnnouncementFeed>();
        expect(announcementTexts(second)).toEqual(newestThrough(30, 11));
        expect(second.next).not.toBeNull();
        const last = (await announcements(leader, second.next!)).json<AnnouncementFeed>();
        expect(announcementTexts(last)).toEqual(newestThrough(10, 2));
        expect(last.next).toBeNull();
        expect((await announcements(leader, "bad-cursor")).statusCode).toBe(400);

        const { db, close } = connect(databaseUrl);
        try {
            const stored = () =>
                db.query.allianceAnnouncements.findMany({
                    where: (announcement, { eq }) => eq(announcement.allianceId, allianceId),
                });
            expect(await stored()).toHaveLength(50);
            expect((await leader.post("/disband")).statusCode).toBe(200);
            expect(await stored()).toEqual([]);
        } finally {
            await close();
        }
        expect((await announcements(leader)).json().error).toBe("NOT_IN_ALLIANCE");
        expect((await announcements(otherLeader)).json()).toEqual({
            announcements: [otherPost.json()],
            next: null,
        });
    });
});

describe("alliance build help against Postgres", () => {
    let enabled: FastifyInstance;
    const buildTarget = { buildingId: "alpha-producer", targetLevel: 2 };
    const buildHelpResearchId = "build-help-research";
    const researchSeconds = 10;
    const buildHelpBuildingId = "build-help-building";
    const bonusBuildSeconds = 20;
    const buildHelpPerkId = "build-help-perk";
    const perkSeconds = 10;
    type Player = Awaited<ReturnType<typeof member>>;

    beforeAll(async () => {
        enabled = await createBuildHelpApp(1);
    });

    afterAll(async () => enabled?.close());

    async function createBuildHelpApp(maxHelpers: number) {
        const directory = await mkdtemp(joinPath(tmpdir(), "build-help-pack-"));
        try {
            await cp(
                fileURLToPath(new URL("../../../content/fixture", import.meta.url)),
                directory,
                {
                    recursive: true,
                }
            );
            const settingsPath = joinPath(directory, "colony.json");
            const settings = JSON.parse(await readFile(settingsPath, "utf8"));
            await writeFile(
                settingsPath,
                JSON.stringify({
                    ...settings,
                    allianceCooldownSeconds: undefined,
                    allianceBuildHelp: { secondsPerHelp: 30, maxHelpers },
                    grants: { ...settings.grants, buildQueues: 2 },
                })
            );
            const researchPath = joinPath(directory, "research.json");
            const research = JSON.parse(await readFile(researchPath, "utf8"));
            await writeFile(
                researchPath,
                JSON.stringify([
                    ...research,
                    {
                        id: buildHelpResearchId,
                        levels: [{ researchSeconds, buildHelpBonusSeconds: 10 }],
                    },
                ])
            );
            const buildingsPath = joinPath(directory, "buildings.json");
            const buildings = JSON.parse(await readFile(buildingsPath, "utf8"));
            await writeFile(
                buildingsPath,
                JSON.stringify([
                    ...buildings,
                    {
                        id: buildHelpBuildingId,
                        levels: [{ buildSeconds: bonusBuildSeconds, buildHelpBonusSeconds: 5 }],
                    },
                ])
            );
            const itemsPath = joinPath(directory, "items.json");
            const items = JSON.parse(await readFile(itemsPath, "utf8"));
            await writeFile(
                itemsPath,
                JSON.stringify([
                    ...items,
                    {
                        id: buildHelpPerkId,
                        effect: { type: "perk", seconds: perkSeconds, buildHelpBonusSeconds: 5 },
                    },
                ])
            );
            return await createApp({
                databaseUrl,
                contentPackDir: directory,
                authSecret: "test",
                clock,
            });
        } finally {
            await rm(directory, { recursive: true, force: true });
        }
    }

    async function foundAlliance(leader: Player): Promise<string> {
        const response = await leader.post("", { name: uniqueName("Builders") });
        expect(response.statusCode).toBe(201);
        return response.json().id;
    }

    async function admit(leader: Player, applicant: Player, allianceId: string) {
        expect((await applicant.post("/request", { allianceId })).statusCode).toBe(200);
        expect((await leader.post("/approve", { colonyId: applicant.id })).statusCode).toBe(200);
    }

    const list = (player: Player, api = enabled) =>
        api.inject({
            method: "GET",
            url: `/colonies/${player.id}/alliance/build-help`,
            headers: player.headers,
        });
    const read = (player: Player, api = enabled) =>
        api.inject({
            method: "GET",
            url: `/colonies/${player.id}`,
            headers: player.headers,
        });
    const build = (player: Player, buildingId = buildTarget.buildingId, api = enabled) =>
        api.inject({
            method: "POST",
            url: `/colonies/${player.id}/builds`,
            headers: player.headers,
            payload: { buildingId },
        });
    const help = (player: Player, requestId: string) =>
        player.post(`/build-help/${requestId}/help`);
    const startHelpResearch = (player: Player, api: FastifyInstance) =>
        api.inject({
            method: "POST",
            url: `/colonies/${player.id}/research`,
            headers: player.headers,
            payload: { researchId: buildHelpResearchId },
        });

    async function startRequest(player: Player, target = buildTarget, api = enabled) {
        const started = await build(player, target.buildingId, api);
        expect(started.statusCode).toBe(201);
        const requested = await player.post("/build-help", target);
        expect(requested.statusCode).toBe(201);
        expect(requested.json()).toMatchObject({
            ...target,
            colonyId: player.id,
            endsAt: started.json().buildQueue[0].endsAt,
            helpCount: 0,
            helpedByYou: false,
        });
        return requested.json<{ id: string; endsAt: string }>();
    }

    it("shows the request to another member and accepts only one concurrent help from them", async () => {
        const owner = await member(enabled);
        const helper = await member(enabled);
        const allianceId = await foundAlliance(owner);
        const request = await startRequest(owner);

        expect((await list(helper)).json().error).toBe("NOT_IN_ALLIANCE");
        expect((await help(helper, request.id)).json().error).toBe("NOT_IN_ALLIANCE");
        expect((await helper.post("/build-help", buildTarget)).json().error).toBe(
            "NOT_IN_ALLIANCE"
        );
        expect((await list({ ...owner, headers: {} })).statusCode).toBe(401);
        expect((await list({ ...owner, headers: helper.headers })).statusCode).toBe(404);
        await admit(owner, helper, allianceId);

        expect((await list(helper)).json()).toEqual({
            maxHelpers: 1,
            requests: [
                {
                    ...request,
                    ...buildTarget,
                    colonyId: owner.id,
                    helpCount: 0,
                    helpedByYou: false,
                },
            ],
        });
        expect((await help(owner, request.id)).json().error).toBe("BUILD_HELP_SELF");
        const helpWithUppercaseIds = (player: Player) =>
            enabled.inject({
                method: "POST",
                headers: player.headers,
                url: `/colonies/${player.id.toUpperCase()}/alliance/build-help/${request.id.toUpperCase()}/help`,
            });
        expect((await helpWithUppercaseIds(owner)).json().error).toBe("BUILD_HELP_SELF");
        expect((await owner.post("/build-help", buildTarget)).json().error).toBe(
            "BUILD_HELP_ALREADY_REQUESTED"
        );
        expect(
            (await owner.post("/build-help", { ...buildTarget, targetLevel: 3 })).json().error
        ).toBe("UNKNOWN_ACTIVE_UPGRADE");

        const responses = await Promise.all([
            help(helper, request.id),
            helpWithUppercaseIds(helper),
        ]);
        expect(
            responses.map((response) => response.statusCode).toSorted((left, right) => left - right)
        ).toEqual([204, 409]);
        expect(responses.find((response) => response.statusCode === 409)?.json().error).toBe(
            "BUILD_HELP_ALREADY_GIVEN"
        );
        const shortenedEnd = new Date(Date.parse(request.endsAt) - 30_000).toISOString();
        expect((await read(owner)).json().buildQueue).toMatchObject([{ endsAt: shortenedEnd }]);
        expect((await list(helper)).json().requests).toMatchObject([
            { endsAt: shortenedEnd, helpCount: 1, helpedByYou: true },
        ]);

        clock.advance(30);
        expect((await list(helper)).json().requests).toEqual([]);
        expect((await read(owner)).json().buildings[buildTarget.buildingId]).toBe(2);
        expect((await help(helper, request.id)).json().error).toBe("UNKNOWN_BUILD_HELP_REQUEST");
        expect((await build(owner, "hospital")).statusCode).toBe(201);
        expect((await help(helper, request.id)).statusCode).toBe(404);
        expect((await read(owner)).json().buildQueue[0].endsAt).toBe(
            new Date(clock.t + 60_000).toISOString()
        );
    });

    it("enforces the cap atomically across different helpers", async () => {
        const owner = await member(enabled);
        const first = await member(enabled);
        const second = await member(enabled);
        const allianceId = await foundAlliance(owner);
        await admit(owner, first, allianceId);
        await admit(owner, second, allianceId);
        const request = await startRequest(owner);

        const responses = await Promise.all([help(first, request.id), help(second, request.id)]);
        expect(
            responses.map((response) => response.statusCode).toSorted((left, right) => left - right)
        ).toEqual([204, 409]);
        expect(responses.find((response) => response.statusCode === 409)?.json().error).toBe(
            "BUILD_HELP_LIMIT_REACHED"
        );
        expect((await list(owner)).json().requests).toMatchObject([
            {
                id: request.id,
                helpCount: 1,
                endsAt: new Date(Date.parse(request.endsAt) - 30_000).toISOString(),
            },
        ]);
    });

    it("adds the requester's newly settled research bonus on the next help", async () => {
        const api = await createBuildHelpApp(2);
        try {
            const owner = await member(api);
            const first = await member(api);
            const second = await member(api);
            const allianceId = await foundAlliance(owner);
            await admit(owner, first, allianceId);
            await admit(owner, second, allianceId);
            const target = { buildingId: "storehouse", targetLevel: 1 };
            const request = await startRequest(owner, target, api);
            expect((await startHelpResearch(owner, api)).statusCode).toBe(201);

            expect((await help(first, request.id)).statusCode).toBe(204);
            const firstEnd = Date.parse(request.endsAt) - 30_000;
            const afterFirstHelp = {
                id: request.id,
                endsAt: new Date(firstEnd).toISOString(),
                helpCount: 1,
            };
            expect((await list(second, api)).json().requests).toMatchObject([afterFirstHelp]);

            clock.advance(researchSeconds);
            expect((await list(second, api)).json().requests).toMatchObject([afterFirstHelp]);
            expect((await help(second, request.id)).statusCode).toBe(204);
            const endsAt = new Date(firstEnd - 40_000).toISOString();
            expect((await read(owner, api)).json()).toMatchObject({
                research: { [buildHelpResearchId]: 1 },
                researchQueue: [],
                buildQueue: [{ ...target, endsAt }],
            });
            expect((await list(second, api)).json().requests).toMatchObject([
                { id: request.id, endsAt, helpCount: 2, helpedByYou: true },
            ]);
        } finally {
            await api.close();
        }
    });

    it("adds the requester's newly settled building bonus on the same request's next help", async () => {
        const api = await createBuildHelpApp(2);
        try {
            const owner = await member(api);
            const first = await member(api);
            const second = await member(api);
            const allianceId = await foundAlliance(owner);
            await admit(owner, first, allianceId);
            await admit(owner, second, allianceId);

            expect((await startHelpResearch(owner, api)).statusCode).toBe(201);
            clock.advance(researchSeconds);
            const target = { buildingId: "storehouse", targetLevel: 1 };
            const request = await startRequest(owner, target, api);
            expect((await build(owner, buildHelpBuildingId, api)).statusCode).toBe(201);

            expect((await help(first, request.id)).statusCode).toBe(204);
            const firstEnd = Date.parse(request.endsAt) - 40_000;
            const afterFirstHelp = {
                id: request.id,
                endsAt: new Date(firstEnd).toISOString(),
                helpCount: 1,
            };
            expect((await list(second, api)).json().requests).toMatchObject([afterFirstHelp]);

            clock.advance(bonusBuildSeconds);
            expect((await read(owner, api)).json()).toMatchObject({
                buildings: { [buildHelpBuildingId]: 1 },
                buildQueue: [{ ...target, endsAt: afterFirstHelp.endsAt }],
            });
            expect((await help(second, request.id)).statusCode).toBe(204);
            const endsAt = new Date(firstEnd - 45_000).toISOString();
            expect((await read(owner, api)).json()).toMatchObject({
                buildings: { [buildHelpBuildingId]: 1 },
                research: { [buildHelpResearchId]: 1 },
                buildQueue: [{ ...target, endsAt }],
            });
            expect((await list(second, api)).json().requests).toMatchObject([
                { id: request.id, endsAt, helpCount: 2, helpedByYou: true },
            ]);
        } finally {
            await api.close();
        }
    });

    it("adds the requester's perk bonus only on helps before it expires", async () => {
        const api = await createBuildHelpApp(2);
        try {
            const owner = await member(api);
            const first = await member(api);
            const second = await member(api);
            const allianceId = await foundAlliance(owner);
            await admit(owner, first, allianceId);
            await admit(owner, second, allianceId);

            expect((await startHelpResearch(owner, api)).statusCode).toBe(201);
            expect((await build(owner, buildHelpBuildingId, api)).statusCode).toBe(201);
            clock.advance(Math.max(researchSeconds, bonusBuildSeconds));
            const target = { buildingId: "storehouse", targetLevel: 1 };
            const request = await startRequest(owner, target, api);

            const { db, close } = connect(databaseUrl);
            try {
                await new PgUnitOfWork(db).run(async ({ colonies }) => {
                    const colony = await colonies.findByIdForUpdate(owner.id);
                    if (!colony) {
                        throw new Error("missing build help requester");
                    }
                    await colonies.update({
                        ...colony,
                        items: { ...colony.items, [buildHelpPerkId]: 1 },
                    });
                });
            } finally {
                await close();
            }
            const used = await api.inject({
                method: "POST",
                url: `/colonies/${owner.id}/items/${buildHelpPerkId}/use`,
                headers: owner.headers,
                payload: {},
            });
            expect(used.statusCode).toBe(200);
            expect(used.json()).toMatchObject({
                items: { [buildHelpPerkId]: 0 },
                perks: [{ itemId: buildHelpPerkId }],
                buildQueue: [{ ...target, endsAt: request.endsAt }],
            });

            expect((await help(first, request.id)).statusCode).toBe(204);
            const firstEnd = Date.parse(request.endsAt) - 50_000;
            const afterFirstHelp = {
                id: request.id,
                endsAt: new Date(firstEnd).toISOString(),
                helpCount: 1,
            };
            expect((await list(second, api)).json().requests).toMatchObject([afterFirstHelp]);

            clock.advance(perkSeconds);
            expect((await read(owner, api)).json()).toMatchObject({
                perks: [],
                buildQueue: [{ ...target, endsAt: afterFirstHelp.endsAt }],
            });
            expect((await help(second, request.id)).statusCode).toBe(204);
            const endsAt = new Date(firstEnd - 45_000).toISOString();
            expect((await read(owner, api)).json().buildQueue).toMatchObject([
                { ...target, endsAt },
            ]);
            expect((await list(second, api)).json().requests).toMatchObject([
                { id: request.id, endsAt, helpCount: 2, helpedByYou: true },
            ]);
        } finally {
            await api.close();
        }
    });

    it("invalidates requests on leave and disband and never revives them on rejoin", async () => {
        const leader = await member(enabled);
        const owner = await member(enabled);
        const helper = await member(enabled);
        const allianceId = await foundAlliance(leader);
        await admit(leader, owner, allianceId);
        await admit(leader, helper, allianceId);
        const request = await startRequest(owner);
        expect((await help(helper, request.id)).statusCode).toBe(204);

        expect((await helper.post("/leave")).statusCode).toBe(200);
        expect((await help(helper, request.id)).json().error).toBe("NOT_IN_ALLIANCE");
        await foundAlliance(helper);
        expect((await list(helper)).json().requests).toEqual([]);
        expect((await help(helper, request.id)).json().error).toBe("UNKNOWN_BUILD_HELP_REQUEST");

        expect((await owner.post("/leave")).statusCode).toBe(200);
        expect((await list(leader)).json().requests).toEqual([]);
        await admit(leader, owner, allianceId);
        expect((await list(leader)).json().requests).toEqual([]);
        expect((await help(leader, request.id)).json().error).toBe("UNKNOWN_BUILD_HELP_REQUEST");
        const renewed = await owner.post("/build-help", buildTarget);
        expect(renewed.statusCode).toBe(201);
        expect(renewed.json().id).not.toBe(request.id);
        expect(renewed.json().helpCount).toBe(1);
        expect((await help(leader, renewed.json().id)).json().error).toBe(
            "BUILD_HELP_LIMIT_REACHED"
        );

        expect((await leader.post("/disband")).statusCode).toBe(200);
        const newAllianceId = await foundAlliance(owner);
        await admit(owner, leader, newAllianceId);
        expect((await list(leader)).json().requests).toEqual([]);
        expect((await help(leader, renewed.json().id)).json().error).toBe(
            "UNKNOWN_BUILD_HELP_REQUEST"
        );
    });

    it("leaves ordinary builds and alliances unchanged when the pack opts out", async () => {
        const owner = await member();
        const allianceId = await foundAlliance(owner);
        const helper = await member();
        await admit(owner, helper, allianceId);
        expect((await build(owner, buildTarget.buildingId, app)).statusCode).toBe(201);

        const responses = await Promise.all([
            list(helper, app),
            owner.post("/build-help", buildTarget),
            help(helper, allianceId),
        ]);
        for (const response of responses) {
            expect(response.statusCode).toBe(404);
            expect(response.json().error).toBe("ALLIANCE_BUILD_HELP_DISABLED");
        }
        expect((await read(owner, app)).json().buildQueue).toMatchObject([
            {
                ...buildTarget,
                endsAt: new Date(clock.t + 60_000).toISOString(),
            },
        ]);
    });
});

/** Calls an admin route with the admin token (or `token`). */
const admin = (
    method: "GET" | "POST" | "PUT" | "DELETE",
    url: string,
    payload?: object,
    token = "admin"
) =>
    app.inject({
        method,
        url,
        headers: { authorization: `Bearer ${token}` },
        ...(payload ? { payload } : {}),
    });
/** `offsetSeconds` from the fake clock's now, as ISO. */
const iso = (offsetSeconds: number) => new Date(clock.t + offsetSeconds * 1000).toISOString();

type EventJson = {
    eventId: string;
    points: number;
    state: string;
    eligible: boolean;
    tiers: Array<{ claimed: boolean; reached: boolean }>;
};

describe("timed events", () => {
    it("schedules windows behind ADMIN_TOKEN and deletes them only while upcoming", async () => {
        expect((await admin("GET", "/admin/event-windows", undefined, "wrong")).statusCode).toBe(
            401
        );
        const past = await admin("POST", "/admin/event-windows", {
            templateId: "gather-sprint",
            startsAt: iso(-1),
        });
        expect(past.json().error).toBe("INVALID_EVENT_WINDOW");
        const unknown = await admin("POST", "/admin/event-windows", {
            templateId: "nope",
            startsAt: iso(10),
        });
        expect(unknown.json().error).toBe("UNKNOWN_EVENT_TEMPLATE");

        const created = await admin("POST", "/admin/event-windows", {
            templateId: "gather-sprint",
            startsAt: iso(10),
        });
        expect(created.statusCode).toBe(201);
        const window = created.json();
        expect(window.endsAt).toBe(iso(10 + 3600));
        const listed = (await admin("GET", "/admin/event-windows")).json().windows;
        expect(listed.map((w: { id: string }) => w.id)).toContain(window.id);

        clock.advance(10);
        const started = await admin("DELETE", `/admin/event-windows/${window.id}`);
        expect(started.json().error).toBe("EVENT_STARTED");

        const upcoming = await admin("POST", "/admin/event-windows", {
            templateId: "gather-sprint",
            startsAt: iso(100),
            endsAt: iso(200),
        });
        expect(
            (await admin("DELETE", `/admin/event-windows/${upcoming.json().id}`)).statusCode
        ).toBe(204);
        expect(
            (await admin("DELETE", `/admin/event-windows/${upcoming.json().id}`)).statusCode
        ).toBe(404);
    });

    it("scores gathering at the return, lets tiers be claimed, and delivers the rest", async () => {
        // Let anything an earlier test left on node-1 come home and the node refill.
        clock.advance(7200);
        const c = await armedColony();
        const window = (
            await admin("POST", "/admin/event-windows", {
                templateId: "gather-sprint",
                startsAt: iso(0),
            })
        ).json();
        const events = async (): Promise<Array<EventJson>> =>
            (
                await app.inject({
                    method: "GET",
                    url: `/colonies/${c.id}/events`,
                    headers: c.headers,
                })
            ).json().events;
        const claim = (tier: number) =>
            app.inject({
                method: "POST",
                url: `/colonies/${c.id}/events/${window.id}/claim`,
                headers: c.headers,
                payload: { tier },
            });

        const listed = (
            await app.inject({ method: "GET", url: "/events", headers: c.headers })
        ).json();
        expect(listed.events.find((e: { id: string }) => e.id === window.id)).toMatchObject({
            state: "active",
        });
        expect((await claim(0)).json()).toMatchObject({ error: "TIER_NOT_REACHED" });

        expect((await c.march({ nodeId: "node-1", army: { "unit-a": 2 } })).statusCode).toBe(201);
        clock.advance(1200);
        // 200 beta: floor(200 / 10) + 5 for the level-1 node.
        const mine = (await events()).find((e) => e.eventId === window.id)!;
        expect(mine).toMatchObject({ points: 25, eligible: true, state: "active" });

        const claimed = await claim(0);
        expect(claimed.statusCode).toBe(200);
        expect(claimed.json().event.tiers[0]).toMatchObject({ reached: true, claimed: true });
        expect((await claim(0)).json().error).toBe("ALREADY_CLAIMED");

        // Past endsAt + claimSeconds: the next settle delivers tier 1 and files a report.
        clock.advance(3600 + 600);
        expect((await claim(1)).json().error).toBe("EVENT_CLOSED");
        const rewarded = (await inbox(c)).find((r) => r.type === "event.rewarded");
        expect(rewarded).toMatchObject({
            id: `event:${window.id}`,
            payload: { eventId: window.id, points: 25, tiers: [1] },
        });
        const colony = await c.get();
        expect(colony.items["speedup-1m"]).toBe(2);
        clock.advance(60);
        expect((await inbox(c)).filter((r) => r.type === "event.rewarded")).toHaveLength(1);
    });

    it("keeps recurring schedules behind ADMIN_TOKEN, deletable only before they start", async () => {
        expect((await admin("GET", "/admin/event-schedules", undefined, "wrong")).statusCode).toBe(
            401
        );
        const request = {
            templateId: "gather-sprint",
            anchorAt: iso(10),
            periodSeconds: 7200,
            slots: [
                { offsetSeconds: 0 },
                { offsetSeconds: 3600, templateId: "storehouse-gathering" },
            ],
        };
        const past = await admin("POST", "/admin/event-schedules", {
            ...request,
            anchorAt: iso(-1),
        });
        expect(past.json().error).toBe("INVALID_EVENT_SCHEDULE");
        const unknown = await admin("POST", "/admin/event-schedules", {
            ...request,
            slots: [{ offsetSeconds: 0, templateId: "nope" }],
        });
        expect(unknown.json().error).toBe("UNKNOWN_EVENT_TEMPLATE");
        // Past what a period or offset is stored in.
        const huge = await admin("POST", "/admin/event-schedules", {
            ...request,
            periodSeconds: 2 ** 31,
        });
        expect(huge.statusCode).toBe(400);

        const created = await admin("POST", "/admin/event-schedules", request);
        expect(created.statusCode).toBe(201);
        const schedule = created.json();
        expect(schedule).toMatchObject({ ...request, untilAt: null });
        const listed = (await admin("GET", "/admin/event-schedules")).json().schedules;
        expect(listed.map((s: { id: string }) => s.id)).toContain(schedule.id);

        clock.advance(3600 + 20);
        const started = await admin("DELETE", `/admin/event-schedules/${schedule.id}`);
        expect(started.json().error).toBe("EVENT_STARTED");
        // Stopping keeps the window that started (the second slot) and makes no more.
        const stopped = await admin("POST", `/admin/event-schedules/${schedule.id}/stop`);
        expect(stopped.json()).toMatchObject({ id: schedule.id, untilAt: iso(0) });
        const runningIds = [`${schedule.id}:${iso(-3610)}`, `${schedule.id}:${iso(-10)}`];
        const { headers } = await armedColony();
        const { events } = (await app.inject({ method: "GET", url: "/events", headers })).json<{
            events: Array<{ id: string }>;
        }>();
        // The first slot's window has ended but is still claimable.
        expect(events.map((e) => e.id).filter((id) => id.startsWith(`${schedule.id}:`))).toEqual(
            runningIds
        );

        const upcoming = await admin("POST", "/admin/event-schedules", {
            ...request,
            anchorAt: iso(100),
        });
        const remove = () => admin("DELETE", `/admin/event-schedules/${upcoming.json().id}`);
        expect((await remove()).statusCode).toBe(204);
        expect((await remove()).statusCode).toBe(404);
    });

    it("runs the template chosen for a selective slot before each window's cutoff", async () => {
        const { headers } = await armedColony();
        const schedule = (
            await admin("POST", "/admin/event-schedules", {
                templateId: "gather-sprint",
                anchorAt: iso(10),
                periodSeconds: 7200,
                slots: [
                    {
                        offsetSeconds: 3600,
                        options: ["gather-sprint", "storehouse-gathering"],
                        cutoffSeconds: 1800,
                    },
                ],
            })
        ).json();
        const choose = (templateId: string, offsetSeconds = 3600) =>
            admin("PUT", `/admin/event-schedules/${schedule.id}/slots/${offsetSeconds}/choice`, {
                templateId,
            });
        const templates = async () =>
            Object.fromEntries(
                (await app.inject({ method: "GET", url: "/events", headers }))
                    .json<{ events: Array<{ id: string; templateId: string }> }>()
                    .events.filter((e) => e.id.startsWith(`${schedule.id}:`))
                    .map((e) => [e.id.slice(schedule.id.length + 1), e.templateId])
            );
        const [first, second] = [iso(3610), iso(3610 + 7200)];

        // Nothing chosen yet: the slot's default.
        expect((await templates())[first]).toBe("gather-sprint");
        expect((await choose("nope")).json().error).toBe("INVALID_EVENT_CHOICE");
        expect((await choose("storehouse-gathering", 0)).json().error).toBe("INVALID_EVENT_CHOICE");
        const chosen = await choose("storehouse-gathering");
        expect(chosen.statusCode).toBe(200);
        expect(chosen.json().choices).toEqual([
            { offsetSeconds: 3600, templateId: "storehouse-gathering", chosenAt: iso(0) },
        ]);
        expect(await templates()).toMatchObject({
            [first]: "storehouse-gathering",
            [second]: "storehouse-gathering",
        });

        // Past the first window's cutoff, a new choice only changes the windows after it.
        clock.advance(1900);
        await choose("gather-sprint");
        expect(await templates()).toMatchObject({
            [first]: "storehouse-gathering",
            [second]: "gather-sprint",
        });
        const unknown = await admin(
            "PUT",
            `/admin/event-schedules/${crypto.randomUUID()}/slots/3600/choice`,
            { templateId: "gather-sprint" }
        );
        expect(unknown.json().error).toBe("UNKNOWN_EVENT");
        // Keep its windows out of the tests after this one.
        await admin("POST", `/admin/event-schedules/${schedule.id}/stop`);
    });

    it("scores, claims and delivers in a scheduled window like a one-off one", async () => {
        clock.advance(7200);
        const c = await armedColony();
        const schedule = (
            await admin("POST", "/admin/event-schedules", {
                templateId: "gather-sprint",
                anchorAt: iso(0),
                periodSeconds: 7200,
                slots: [{ offsetSeconds: 0 }],
            })
        ).json();
        const windowId = `${schedule.id}:${iso(0)}`;
        const nextId = `${schedule.id}:${iso(7200)}`;
        const claim = (tier: number) =>
            app.inject({
                method: "POST",
                url: `/colonies/${c.id}/events/${windowId}/claim`,
                headers: c.headers,
                payload: { tier },
            });

        const listed = (
            await app.inject({ method: "GET", url: "/events", headers: c.headers })
        ).json<{ events: Array<{ id: string }> }>().events;
        // Windows starting up to a day ahead are listed: now, then every 2 hours through +24h.
        const ofSchedule = listed.filter((e) => e.id.startsWith(`${schedule.id}:`));
        expect(ofSchedule).toHaveLength(13);
        expect(ofSchedule.slice(0, 2)).toMatchObject([
            { id: windowId, templateId: "gather-sprint", state: "active" },
            { id: nextId, state: "upcoming" },
        ]);

        // Two marches in turn take the node's whole pool of 300 beta, whatever an earlier test
        // left in it: floor(300 / 10) + 2 × 5 = 40 points.
        expect((await c.march({ nodeId: "node-1", army: { "unit-a": 2 } })).statusCode).toBe(201);
        clock.advance(1200 + 600);
        expect((await c.march({ nodeId: "node-1", army: { "unit-a": 2 } })).statusCode).toBe(201);
        clock.advance(1200);
        const mine = (
            await app.inject({ method: "GET", url: `/colonies/${c.id}/events`, headers: c.headers })
        )
            .json()
            .events.find((e: EventJson) => e.eventId === windowId);
        expect(mine).toMatchObject({ points: 40, state: "active" });
        expect((await claim(0)).statusCode).toBe(200);
        expect((await claim(0)).json().error).toBe("ALREADY_CLAIMED");

        clock.advance(3600 + 600);
        expect((await inbox(c)).find((r) => r.type === "event.rewarded")).toMatchObject({
            id: `event:${windowId}`,
            payload: { eventId: windowId, points: 40, tiers: [1] },
        });
        expect((await admin("POST", `/admin/event-schedules/${schedule.id}/stop`)).statusCode).toBe(
            200
        );
    });

    it("pools alliance points by the fact's alliance and gives each member its own tiers", async () => {
        const gatherer = await armedColony();
        const claimer = await armedColony();
        const idle = await armedColony();
        const allianceId = (await alliance(gatherer, "", { name: uniqueName("eventers") })).json()
            .id;
        await join(gatherer, claimer, allianceId);
        await join(gatherer, idle, allianceId);
        // A stint covers (joinedAt, leftAt]: membership counts from just after the join.
        clock.advance(1);
        const window = (
            await admin("POST", "/admin/event-windows", {
                templateId: "gather-sprint",
                startsAt: iso(0),
            })
        ).json();
        const mine = async (c: { id: string; headers: object }) =>
            (
                await app.inject({
                    method: "GET",
                    url: `/colonies/${c.id}/events`,
                    headers: c.headers,
                })
            )
                .json()
                .events.find((e: EventJson) => e.eventId === window.id);
        const claim = (c: { id: string; headers: object }, tier: number, scope?: string) =>
            app.inject({
                method: "POST",
                url: `/colonies/${c.id}/events/${window.id}/claim`,
                headers: c.headers,
                payload: { tier, ...(scope ? { scope } : {}) },
            });

        expect((await claim(claimer, 0, "alliance")).json().error).toBe("TIER_NOT_REACHED");
        // Two marches in turn take the node's whole pool of 300 beta (see the schedule test):
        // 30 + 2 × 5 = 40 personal points, and 30 × 2 + 2 × 5 × 0 = 60 for the alliance.
        const gather = () => gatherer.march({ nodeId: "node-1", army: { "unit-a": 2 } });
        expect((await gather()).statusCode).toBe(201);
        clock.advance(1200 + 600);
        expect((await gather()).statusCode).toBe(201);
        clock.advance(1200);
        expect(await mine(gatherer)).toMatchObject({
            points: 40,
            alliance: { allianceId, points: 60 },
        });

        // Totals count what members have saved: the claim saves the gatherer's settle.
        expect((await claim(claimer, 0, "alliance")).json().error).toBe("TIER_NOT_REACHED");
        expect((await claim(gatherer, 0)).statusCode).toBe(200);

        // Points stay with the alliance the gatherer was in when they landed.
        expect((await alliance(gatherer, "/leave")).statusCode).toBe(200);
        clock.advance(1);
        expect((await mine(gatherer)).alliance).toBeNull();
        expect(await mine(claimer)).toMatchObject({
            points: 0,
            alliance: {
                points: 60,
                tiers: [
                    { reached: true, claimed: false },
                    { reached: true, claimed: false },
                ],
            },
        });

        const claimed = await claim(claimer, 0, "alliance");
        expect(claimed.json()).toMatchObject({ resources: { alpha: 20 } });
        expect(claimed.json().event.alliance.tiers[0].claimed).toBe(true);
        expect((await claim(claimer, 0, "alliance")).json().error).toBe("ALREADY_CLAIMED");
        expect((await claim(claimer, 0)).json().error).toBe("TIER_NOT_REACHED");
        expect((await claim(gatherer, 0, "alliance")).json().error).toBe("NOT_IN_ALLIANCE");

        // After the claim period, each member gets what it didn't claim, even with no points.
        clock.advance(3600 + 600);
        expect((await inbox(idle)).find((r) => r.type === "event.rewarded")).toMatchObject({
            id: `event:${window.id}`,
            payload: { tiers: [], allianceId, alliancePoints: 60, allianceTiers: [0, 1] },
        });
        expect((await inbox(claimer)).find((r) => r.type === "event.rewarded")).toMatchObject({
            payload: { tiers: [], allianceTiers: [1] },
        });
        expect((await inbox(gatherer)).find((r) => r.type === "event.rewarded")).toMatchObject({
            payload: { tiers: [1], allianceId: null, allianceTiers: [] },
        });
        clock.advance(60);
        expect((await inbox(idle)).filter((r) => r.type === "event.rewarded")).toHaveLength(1);
    });

    it("claims and delivers alliance tiers by the frozen totals once finalised", async () => {
        clock.advance(7200);
        const gatherer = await armedColony();
        const teammate = await armedColony();
        const allianceId = (await alliance(gatherer, "", { name: uniqueName("freezers") })).json()
            .id;
        await join(gatherer, teammate, allianceId);
        clock.advance(1);
        const window = (
            await admin("POST", "/admin/event-windows", {
                templateId: "gather-sprint",
                startsAt: iso(0),
            })
        ).json();
        const allianceOf = async (c: { id: string; headers: object }) =>
            (
                await app.inject({
                    method: "GET",
                    url: `/colonies/${c.id}/events`,
                    headers: c.headers,
                })
            )
                .json()
                .events.find((e: EventJson) => e.eventId === window.id).alliance;

        // 60 alliance points, as in the test above; the claim saves the gatherer's settle.
        const gather = () => gatherer.march({ nodeId: "node-1", army: { "unit-a": 2 } });
        expect((await gather()).statusCode).toBe(201);
        clock.advance(1200 + 600);
        expect((await gather()).statusCode).toBe(201);
        clock.advance(1200);
        await app.inject({
            method: "POST",
            url: `/colonies/${gatherer.id}/events/${window.id}/claim`,
            headers: gatherer.headers,
            payload: { tier: 0 },
        });

        // Past the end (gather-sprint settles at once), a leaderboard read freezes 60.
        clock.advance(3600 - 3000);
        const board = await app.inject({
            method: "GET",
            url: `/events/${window.id}/leaderboard?scope=alliance`,
            headers: teammate.headers,
        });
        expect(board.json()).toMatchObject({ final: true, entries: [{ id: allianceId }] });
        const frozen: number = board.json().entries[0].points;

        // A saved total that moves after that (here by hand) no longer changes the tiers.
        const { db, close } = connect(databaseUrl);
        await new PgUnitOfWork(db).run(async (repositories) => {
            const saved = (await repositories.colonies.findByIdForUpdate(gatherer.id))!;
            await repositories.colonies.update({
                ...saved,
                events: saved.events.map((progress) =>
                    progress.window.id === window.id
                        ? { ...progress, alliancePoints: { [allianceId]: 1000 } }
                        : progress
                ),
            });
        });
        await close();
        expect(await allianceOf(teammate)).toMatchObject({ allianceId, points: frozen });
        clock.advance(600);
        expect((await inbox(teammate)).find((r) => r.type === "event.rewarded")).toMatchObject({
            payload: { allianceId, alliancePoints: frozen },
        });
    });

    it("keeps an idle member's alliance tiers through a kick and a prune", async () => {
        clock.advance(7200);
        const gatherer = await armedColony();
        const idle = await armedColony();
        const allianceId = (await alliance(gatherer, "", { name: uniqueName("idlers") })).json().id;
        await join(gatherer, idle, allianceId);
        clock.advance(1);
        const window = (
            await admin("POST", "/admin/event-windows", {
                templateId: "gather-sprint",
                startsAt: iso(0),
            })
        ).json();

        // 60 alliance points, as in the test above; the claim saves the gatherer's settle.
        const gather = () => gatherer.march({ nodeId: "node-1", army: { "unit-a": 2 } });
        expect((await gather()).statusCode).toBe(201);
        clock.advance(1200 + 600);
        expect((await gather()).statusCode).toBe(201);
        clock.advance(1200);
        await app.inject({
            method: "POST",
            url: `/colonies/${gatherer.id}/events/${window.id}/claim`,
            headers: gatherer.headers,
            payload: { tier: 0 },
        });

        // The idle member's player is away past the claim period, is kicked, and stays away
        // through a prune that runs past the margin and the cooldown.
        clock.advance(3600 + 600);
        expect((await alliance(gatherer, "/kick", { colonyId: idle.id })).statusCode).toBe(200);
        // A later gather lets the prune cut the node's earlier rows, which would hold stints back.
        clock.advance(600);
        expect((await gather()).statusCode).toBe(201);
        clock.advance(1200);
        await inbox(gatherer);
        clock.advance(COOLDOWN_SECONDS + 25 * 3600);
        expect((await prune()).statusCode).toBe(200);

        // Its next settle still delivers the tiers its alliance reached while it was a member.
        expect((await inbox(idle)).find((r) => r.type === "event.rewarded")).toMatchObject({
            id: `event:${window.id}`,
            payload: { tiers: [], allianceId, alliancePoints: 60, allianceTiers: [0, 1] },
        });
    });

    it("ranks provisionally, finalises once after settleSeconds and pays rank rewards", async () => {
        clock.advance(7200);
        const first = await armedColony();
        const second = await armedColony();
        const allianceId = (await alliance(first, "", { name: uniqueName("racers") })).json().id;
        await join(first, second, allianceId);
        clock.advance(1);
        const window = (
            await admin("POST", "/admin/event-windows", {
                templateId: "gather-race",
                startsAt: iso(0),
            })
        ).json();
        const board = (scope = "personal", c: { headers: object } = first) =>
            app.inject({
                method: "GET",
                url: `/events/${window.id}/leaderboard?scope=${scope}`,
                headers: c.headers,
            });

        expect((await board("everyone")).statusCode).toBe(400);
        expect(
            (
                await app.inject({
                    method: "GET",
                    url: `/events/${crypto.randomUUID()}/leaderboard`,
                    headers: first.headers,
                })
            ).statusCode
        ).toBe(404);

        // Two marches in turn take the node's pool of 300 beta, split as an earlier test left it.
        expect((await first.march({ nodeId: "node-1", army: { "unit-a": 2 } })).statusCode).toBe(
            201
        );
        clock.advance(1200 + 600);
        expect((await second.march({ nodeId: "node-1", army: { "unit-a": 2 } })).statusCode).toBe(
            201
        );
        clock.advance(1200);
        // The live ranking counts what colonies have saved: neither has settled since landing.
        expect((await board()).json()).toMatchObject({
            eventId: window.id,
            scope: "personal",
            final: false,
            finalizedAt: null,
            entries: [],
        });

        // Past endsAt, but not yet endsAt + settleSeconds: still provisional.
        clock.advance(3600 - 1200 - 1800);
        expect((await board()).json().final).toBe(false);

        // Reads and a maintenance pass at once: the window is finalised exactly once, after the
        // colonies whose marches landed before the end were settled.
        clock.advance(60);
        const [personal, allianceBoard] = await Promise.all([
            board(),
            board("alliance", second),
            prune(),
        ]);
        const entries: Array<{ id: string; points: number; rank: number }> =
            personal.json().entries;
        expect(personal.json().final).toBe(true);
        expect(entries.map((e) => [e.rank, e.points])).toEqual([
            [1, 20],
            [2, 10],
        ]);
        const [winner, runnerUp] = entries.map((e) => (e.id === first.id ? first : second));
        expect(new Set([winner.id, runnerUp.id])).toEqual(new Set([first.id, second.id]));
        expect(allianceBoard.json()).toMatchObject({
            final: true,
            scope: "alliance",
            entries: [{ id: allianceId, points: 30, rank: 1 }],
        });

        const rankReports = async (c: { id: string; headers: object }) =>
            (await inbox(c)).filter((r) => r.id === `event-rank:${window.id}`);
        expect(await rankReports(winner)).toMatchObject([
            {
                type: "event.rewarded",
                payload: {
                    rank: 1,
                    points: 20,
                    allianceId,
                    allianceRank: 1,
                    alliancePoints: 30,
                    reward: { resources: { alpha: 100 }, items: { "crate-alpha": 1 } },
                },
            },
        ]);
        expect(await rankReports(runnerUp)).toMatchObject([
            { payload: { rank: 2, reward: { items: { "speedup-1m": 1, "crate-alpha": 1 } } } },
        ]);
        expect((await winner.get()).items["crate-alpha"]).toBe(1);

        // Later points can't change a frozen ranking, and it is never paid twice.
        clock.advance(60);
        expect((await prune()).json().finalizedWindows).toBe(0);
        expect((await board()).json().entries).toHaveLength(2);
        expect(await rankReports(winner)).toHaveLength(1);
    });

    it("ranks equal scores by who reached them first, before the lower id", async () => {
        const colonies = [];
        for (let index = 0; index < 2; index++) {
            const headers = await signUp();
            const id: string = (
                await app.inject({ method: "POST", url: "/colonies", headers })
            ).json().id;
            colonies.push({ id, headers });
        }
        // The colony with the higher id, in the later group name, scores first.
        const [late, early] = colonies.toSorted((left, right) => (left.id < right.id ? -1 : 1));
        await admin("PUT", `/admin/colonies/${early.id}/group`, { groupId: "tie-b" });
        await admin("PUT", `/admin/colonies/${late.id}/group`, { groupId: "tie-a" });
        clock.advance(1);
        const window = (
            await admin("POST", "/admin/event-windows", {
                templateId: "spend-drive",
                startsAt: iso(0),
            })
        ).json();
        const board = async (scope: string) =>
            (
                await app.inject({
                    method: "GET",
                    url: `/events/${window.id}/leaderboard?scope=${scope}`,
                    headers: early.headers,
                })
            ).json().entries;

        for (const c of [early, late]) {
            const bought = await app.inject({
                method: "POST",
                url: `/colonies/${c.id}/store/crate-deal/purchase`,
                headers: c.headers,
            });
            expect(bought.statusCode).toBe(200);
            clock.advance(60);
        }

        expect(await board("personal")).toEqual([
            { id: early.id, points: 10, rank: 1 },
            { id: late.id, points: 10, rank: 2 },
        ]);
        expect(await board("group")).toEqual([
            { id: "tie-b", points: 10, rank: 1 },
            { id: "tie-a", points: 10, rank: 2 },
        ]);
    });

    it("finalises a scheduled window with rank rewards in the maintenance pass", async () => {
        clock.advance(7200);
        const c = await armedColony();
        const schedule = (
            await admin("POST", "/admin/event-schedules", {
                templateId: "gather-race",
                anchorAt: iso(0),
                periodSeconds: 7200,
                slots: [{ offsetSeconds: 0 }],
            })
        ).json();
        const windowId = `${schedule.id}:${iso(0)}`;

        expect((await c.march({ nodeId: "node-1", army: { "unit-a": 2 } })).statusCode).toBe(201);
        clock.advance(3600 + 60);
        expect((await prune()).json().finalizedWindows).toBe(1);
        expect((await inbox(c)).find((r) => r.id === `event-rank:${windowId}`)).toMatchObject({
            payload: { eventId: windowId, rank: 1, reward: { resources: { alpha: 100 } } },
        });
        expect(
            (
                await app.inject({
                    method: "GET",
                    url: `/events/${windowId}/leaderboard`,
                    headers: c.headers,
                })
            ).json()
        ).toMatchObject({ final: true, entries: [{ id: c.id, rank: 1 }] });
        expect((await admin("POST", `/admin/event-schedules/${schedule.id}/stop`)).statusCode).toBe(
            200
        );
    });
});

describe("groups and matches", () => {
    it("assigns groups behind ADMIN_TOKEN and ranks groups by their colonies' facts", async () => {
        clock.advance(7200);
        const red = await armedColony();
        const blue = await armedColony();
        const assign = (colonyId: string, groupId: string | null, token?: string) =>
            admin("PUT", `/admin/colonies/${colonyId}/group`, { groupId }, token);

        expect((await assign(red.id, "red", "wrong")).statusCode).toBe(401);
        expect((await assign(crypto.randomUUID(), "red")).statusCode).toBe(404);
        expect((await assign(red.id, "")).statusCode).toBe(400);
        expect((await assign(red.id, "red")).json()).toEqual({ colonyId: red.id, groupId: "red" });
        expect((await assign(blue.id, "blue")).statusCode).toBe(200);
        // A stint covers (joinedAt, leftAt]: the group counts from just after the assignment.
        clock.advance(1);
        const window = (
            await admin("POST", "/admin/event-windows", {
                templateId: "gather-race",
                startsAt: iso(0),
            })
        ).json();
        const board = (scope: string) =>
            app.inject({
                method: "GET",
                url: `/events/${window.id}/leaderboard?scope=${scope}`,
                headers: red.headers,
            });

        expect((await red.march({ nodeId: "node-1", army: { "unit-a": 2 } })).statusCode).toBe(201);
        clock.advance(1200 + 600);
        expect((await blue.march({ nodeId: "node-1", army: { "unit-a": 2 } })).statusCode).toBe(
            201
        );
        clock.advance(1200);
        // Moving the colony later leaves the points with the group it was in when they landed.
        expect((await assign(red.id, "blue")).statusCode).toBe(200);
        expect((await assign(blue.id, null)).json()).toEqual({ colonyId: blue.id, groupId: null });
        clock.advance(3600);

        const personal: Array<{ id: string; points: number }> = (await board("personal")).json()
            .entries;
        const groupOf = (colonyId: string) => (colonyId === red.id ? "red" : "blue");
        const expected = personal
            .map((entry, index) => ({
                id: groupOf(entry.id),
                points: entry.points,
                rank: index + 1,
            }))
            .filter((entry) => entry.points > 0);
        expect(personal).toHaveLength(2);
        expect((await board("group")).json()).toMatchObject({
            scope: "group",
            final: true,
            entries: expected,
        });
    });
    it("pairs groups over windows behind ADMIN_TOKEN and gives each window's winner its victory points", async () => {
        clock.advance(4 * 7200);
        const red = await armedColony();
        const blue = await armedColony();
        await admin("PUT", `/admin/colonies/${red.id}/group`, { groupId: "red" });
        await admin("PUT", `/admin/colonies/${blue.id}/group`, { groupId: "blue" });
        clock.advance(1);
        const windowIds: Array<string> = [];
        for (const offset of [0, 3600, 7200]) {
            const created = await admin("POST", "/admin/event-windows", {
                templateId: "gather-race",
                startsAt: iso(offset),
            });
            windowIds.push(created.json().id);
        }
        const create = (changes: object = {}, token?: string) =>
            admin(
                "POST",
                "/admin/matches",
                { formatId: "weekly", groupIds: ["red", "blue"], windowIds, ...changes },
                token
            );
        const standings = (matchId: string) =>
            app.inject({ method: "GET", url: `/matches/${matchId}`, headers: red.headers });

        expect((await create({}, "wrong")).statusCode).toBe(401);
        expect((await create({ formatId: "nope" })).json().error).toBe("UNKNOWN_MATCH_FORMAT");
        expect((await create({ windowIds: windowIds.slice(1) })).json().error).toBe(
            "INVALID_MATCH"
        );
        expect((await create({ groupIds: ["red"] })).json().error).toBe("INVALID_MATCH");
        expect(
            (await create({ windowIds: [...windowIds.slice(1), crypto.randomUUID()] })).statusCode
        ).toBe(404);
        const created = await create();
        expect(created.statusCode).toBe(201);
        const match = created.json();
        expect(match).toMatchObject({ formatId: "weekly", groupIds: ["red", "blue"], windowIds });
        expect((await admin("GET", "/admin/matches")).json().matches[0]).toEqual(match);
        expect((await standings(crypto.randomUUID())).json().error).toBe("UNKNOWN_MATCH");

        // Red gathers in the first window; nobody scores in the second; blue in the third.
        expect((await red.march({ nodeId: "node-1", army: { "unit-a": 2 } })).statusCode).toBe(201);
        clock.advance(7200 + 60);
        expect((await blue.march({ nodeId: "node-1", army: { "unit-a": 2 } })).statusCode).toBe(
            201
        );
        clock.advance(1800);
        const live = (await standings(match.id)).json();
        expect(live.windows.map((w: { final: boolean }) => w.final)).toEqual([true, true, false]);
        expect(live.windows[0]).toMatchObject({ victoryPoints: 1, winnerGroupId: "red" });
        expect(live.windows[0].points.red).toBeGreaterThan(0);
        expect(live.windows[1]).toMatchObject({
            victoryPoints: 1,
            points: { red: 0, blue: 0 },
            winnerGroupId: null,
        });
        expect(live.windows[2]).toMatchObject({ victoryPoints: 3, winnerGroupId: null });

        clock.advance(3600);
        expect((await standings(match.id)).json()).toMatchObject({
            id: match.id,
            windows: [
                { winnerGroupId: "red" },
                { winnerGroupId: null },
                { final: true, victoryPoints: 3, winnerGroupId: "blue" },
            ],
            groups: [
                { groupId: "blue", victoryPoints: 3 },
                { groupId: "red", victoryPoints: 1 },
            ],
        });
    });
    it("ranks a season's tiers by ranked-phase victory points and moves groups on close", async () => {
        clock.advance(4 * 7200);
        const red = await armedColony();
        const blue = await armedColony();
        await admin("PUT", `/admin/colonies/${red.id}/group`, { groupId: "red" });
        await admin("PUT", `/admin/colonies/${blue.id}/group`, { groupId: "blue" });
        clock.advance(1);
        const windowIds: Array<string> = [];
        for (const offset of [0, 3600, 7200]) {
            const created = await admin("POST", "/admin/event-windows", {
                templateId: "gather-race",
                startsAt: iso(offset),
            });
            windowIds.push(created.json().id);
        }
        const match = (
            await admin("POST", "/admin/matches", {
                formatId: "weekly",
                groupIds: ["red", "blue"],
                windowIds,
            })
        ).json();
        const season = (body: object = {}) =>
            admin("POST", "/admin/seasons", {
                tiers: [
                    ["red", "green"],
                    ["blue", "gold"],
                ],
                promote: 1,
                demote: 1,
                matchIds: [match.id],
                phases: [
                    { name: "warm-up", startsAt: iso(0), endsAt: iso(7200), ranked: false },
                    { name: "ranked", startsAt: iso(7200), endsAt: iso(10800), ranked: true },
                ],
                ...body,
            });

        expect((await season({ promote: 2 })).json().error).toBe("INVALID_SEASON");
        expect((await season({ matchIds: [crypto.randomUUID()] })).json().error).toBe(
            "UNKNOWN_MATCH"
        );
        const created = await season();
        expect(created.statusCode).toBe(201);
        const { id } = created.json();
        expect((await admin("GET", "/admin/seasons")).json().seasons[0].id).toBe(id);

        // Red wins a warm-up window, which doesn't count; blue wins the ranked one.
        expect((await red.march({ nodeId: "node-1", army: { "unit-a": 2 } })).statusCode).toBe(201);
        clock.advance(7200 + 60);
        expect((await blue.march({ nodeId: "node-1", army: { "unit-a": 2 } })).statusCode).toBe(
            201
        );
        clock.advance(1800 + 3600);
        const read = await app.inject({
            method: "GET",
            url: `/seasons/${id}`,
            headers: red.headers,
        });
        expect(read.json()).toMatchObject({
            closedAt: null,
            nextTiers: null,
            standings: [
                [
                    { groupId: "green", victoryPoints: 0 },
                    { groupId: "red", victoryPoints: 0 },
                ],
                [
                    { groupId: "blue", victoryPoints: 3 },
                    { groupId: "gold", victoryPoints: 0 },
                ],
            ],
        });

        const close = () => admin("POST", `/admin/seasons/${id}/close`);
        const closed = await close();
        expect(closed.statusCode).toBe(200);
        expect(closed.json()).toMatchObject({
            closedAt: new Date(clock.t).toISOString(),
            nextTiers: [
                ["green", "blue"],
                ["gold", "red"],
            ],
        });
        expect((await close()).json().error).toBe("SEASON_CLOSED");
    });
    it("runs a competition week: a selective schedule, a match, finalisation and a season", async () => {
        clock.advance(4 * 7200);
        const day = 86_400;
        // Red only shops; blue gathers.
        const redHeaders = await signUp();
        const redId: string = (
            await app.inject({ method: "POST", url: "/colonies", headers: redHeaders })
        ).json().id;
        const red = { id: redId, headers: redHeaders };
        const blue = await armedColony();
        await admin("PUT", `/admin/colonies/${red.id}/group`, { groupId: "red" });
        await admin("PUT", `/admin/colonies/${blue.id}/group`, { groupId: "blue" });

        // One window a day, its theme chosen per day before a cutoff an hour ahead.
        const schedule = (
            await admin("POST", "/admin/event-schedules", {
                templateId: "gather-race",
                anchorAt: iso(7200),
                periodSeconds: day,
                slots: [
                    {
                        offsetSeconds: 0,
                        options: ["gather-race", "spend-drive"],
                        cutoffSeconds: 3600,
                    },
                ],
            })
        ).json();
        const starts = [7200, 7200 + day, 7200 + 2 * day].map((offset) => iso(offset));
        const windowIds = starts.map((startsAt) => `${schedule.id}:${startsAt}`);
        const choose = (templateId: string) =>
            admin("PUT", `/admin/event-schedules/${schedule.id}/slots/0/choice`, { templateId });
        const match = (
            await admin("POST", "/admin/matches", {
                formatId: "weekly",
                groupIds: ["red", "blue"],
                windowIds,
            })
        ).json();
        const season = (
            await admin("POST", "/admin/seasons", {
                tiers: [
                    ["red", "green"],
                    ["blue", "gold"],
                ],
                promote: 1,
                demote: 1,
                matchIds: [match.id],
                phases: [
                    { name: "ranked", startsAt: starts[0], endsAt: iso(3 * day), ranked: true },
                ],
            })
        ).json();
        const standings = async () =>
            (
                await app.inject({
                    method: "GET",
                    url: `/matches/${match.id}`,
                    headers: red.headers,
                })
            ).json();
        const themes = async () =>
            (await app.inject({ method: "GET", url: "/events", headers: red.headers }))
                .json<{ events: Array<{ id: string; templateId: string }> }>()
                .events.filter((event) => windowIds.includes(event.id))
                .map((event) => event.templateId);

        // Day 1 is a shopping day; past its cutoff, the rest of the week turns to gathering.
        expect((await choose("spend-drive")).statusCode).toBe(200);
        clock.advance(3600 + 1);
        expect((await choose("gather-race")).statusCode).toBe(200);
        advanceTo(starts[0]);
        expect(await themes()).toEqual(["spend-drive", "gather-race"]);

        // Day 1: red buys and wins it. Day 2: nobody scores.
        const bought = await app.inject({
            method: "POST",
            url: `/colonies/${red.id}/store/crate-deal/purchase`,
            headers: red.headers,
        });
        expect(bought.statusCode).toBe(200);
        clock.advance(3600);
        expect((await standings()).windows).toMatchObject([
            { final: true, victoryPoints: 1, points: { red: 10, blue: 0 }, winnerGroupId: "red" },
            { final: false, winnerGroupId: null },
            { final: false, winnerGroupId: null },
        ]);

        // Day 3, worth 3: blue gathers; the maintenance pass finalises the race and pays its
        // winner, after which the match reads the frozen ranking.
        advanceTo(starts[2]);
        expect((await blue.march({ nodeId: "node-1", army: { "unit-a": 2 } })).statusCode).toBe(
            201
        );
        clock.advance(3600 + 60);
        expect((await prune()).json().finalizedWindows).toBeGreaterThanOrEqual(1);
        // Its alpha is at the storage cap by now, so the reward credits what fits.
        expect(
            (await inbox(blue)).find((r) => r.id === `event-rank:${windowIds[2]}`)
        ).toMatchObject({ payload: { eventId: windowIds[2], rank: 1 } });
        const week = await standings();
        expect(week.windows.map((w: { final: boolean }) => w.final)).toEqual([true, true, true]);
        expect(week.windows[2].points.blue).toBeGreaterThan(0);
        expect(week).toMatchObject({
            windows: [{ winnerGroupId: "red" }, { winnerGroupId: null }, { winnerGroupId: "blue" }],
            groups: [
                { groupId: "blue", victoryPoints: 3 },
                { groupId: "red", victoryPoints: 1 },
            ],
        });

        // Closing the season moves blue up and green, last of the top tier, down.
        const closed = await admin("POST", `/admin/seasons/${season.id}/close`);
        expect(closed.json()).toMatchObject({
            standings: [
                [
                    { groupId: "red", victoryPoints: 1 },
                    { groupId: "green", victoryPoints: 0 },
                ],
                [
                    { groupId: "blue", victoryPoints: 3 },
                    { groupId: "gold", victoryPoints: 0 },
                ],
            ],
            nextTiers: [
                ["red", "blue"],
                ["gold", "green"],
            ],
        });
        expect((await admin("POST", `/admin/event-schedules/${schedule.id}/stop`)).statusCode).toBe(
            200
        );
    });
    it("reads and closes a match and season whose window was deleted", async () => {
        clock.advance(4 * 7200);
        const red = await armedColony();
        const windowIds: Array<string> = [];
        for (const offset of [10, 3600, 7200]) {
            const created = await admin("POST", "/admin/event-windows", {
                templateId: "gather-race",
                startsAt: iso(offset),
            });
            windowIds.push(created.json().id);
        }
        const match = (
            await admin("POST", "/admin/matches", {
                formatId: "weekly",
                groupIds: ["red", "blue"],
                windowIds,
            })
        ).json();
        const season = (
            await admin("POST", "/admin/seasons", {
                tiers: [["red", "blue"]],
                promote: 0,
                demote: 0,
                matchIds: [match.id],
                phases: [{ name: "ranked", startsAt: iso(0), endsAt: iso(10800), ranked: true }],
            })
        ).json();

        // The last window is still upcoming, so an operator may delete it.
        expect((await admin("DELETE", `/admin/event-windows/${windowIds[2]}`)).statusCode).toBe(
            204
        );

        // A window that no longer exists scores nothing and is won by nobody.
        const standings = await app.inject({
            method: "GET",
            url: `/matches/${match.id}`,
            headers: red.headers,
        });
        expect(standings.statusCode).toBe(200);
        expect(standings.json().windows[2]).toEqual({
            windowId: windowIds[2],
            victoryPoints: 3,
            final: true,
            points: { red: 0, blue: 0 },
            winnerGroupId: null,
        });
        const read = await app.inject({
            method: "GET",
            url: `/seasons/${season.id}`,
            headers: red.headers,
        });
        expect(read.statusCode).toBe(200);
        expect((await admin("POST", `/admin/seasons/${season.id}/close`)).statusCode).toBe(200);
    });
});

describe("receipt persistence", () => {
    it("rolls back receipt inserts and persists the original snapshot per provider transaction", async () => {
        const { accountId, token } = (
            await app.inject({ method: "POST", url: "/accounts", payload: { name: "buyer" } })
        ).json();
        const { id: colonyId } = (
            await app.inject({
                method: "POST",
                url: "/colonies",
                headers: { authorization: `Bearer ${token}` },
            })
        ).json();
        const receipt: Receipt = {
            provider: "fake",
            transactionId: `repository:${colonyId}`,
            productId: "starter.pack",
            status: "granted",
            accountId,
            colonyId,
            grantedAt: clock.now(),
            voidedAt: null,
            amounts: { alpha: 4.5 },
            debtPaid: { alpha: 2 },
            items: { "crate-alpha": 1 },
            unrecoveredItems: {},
            eventPoints: [
                { windowId: "window", personalPoints: 2, group: { id: "group", points: 1 } },
            ],
            questProgress: [
                {
                    questId: "weekly",
                    periodStart: new Date("2026-01-05T00:00:00Z"),
                    points: { 0: 2, 2: 1 },
                },
            ],
        };
        const { db, close } = connect(databaseUrl);
        const unitOfWork = new PgUnitOfWork(db);
        try {
            await expect(
                unitOfWork.run(async ({ receipts }) => {
                    expect(await receipts.insertIfNew(receipt)).toBe(true);
                    throw new Error("rollback receipt");
                })
            ).rejects.toThrow("rollback receipt");
            expect(await unitOfWork.run(({ receipts }) => receipts.find(receipt))).toBeNull();

            expect(await unitOfWork.run(({ receipts }) => receipts.insertIfNew(receipt))).toBe(
                true
            );
            expect(
                await unitOfWork.run(({ receipts }) =>
                    receipts.insertIfNew({ ...receipt, amounts: { alpha: 900 } })
                )
            ).toBe(false);
            expect(await unitOfWork.run(({ receipts }) => receipts.find(receipt))).toEqual(receipt);
            expect(
                await unitOfWork.run(({ receipts }) =>
                    receipts.insertIfNew({ ...receipt, provider: "another" })
                )
            ).toBe(true);

            const refund = { voidedAt: clock.now(), unrecoveredItems: { "crate-alpha": 1 } };
            await expect(
                unitOfWork.run(async ({ receipts, accounts }) => {
                    expect(await receipts.markVoided(receipt, refund)).toBe(true);
                    await accounts.recordRefund(accountId);
                    throw new Error("rollback refund");
                })
            ).rejects.toThrow("rollback refund");
            expect(await unitOfWork.run(({ receipts }) => receipts.find(receipt))).toEqual(receipt);
            expect(
                await unitOfWork.run(({ accounts }) => accounts.findById(accountId))
            ).toMatchObject({
                refundCount: 0,
            });

            await unitOfWork.run(async ({ receipts, accounts }) => {
                expect(await receipts.markVoided(receipt, refund)).toBe(true);
                expect(await receipts.markVoided(receipt, refund)).toBe(false);
                await accounts.recordRefund(accountId);
            });
            expect(await unitOfWork.run(({ receipts }) => receipts.find(receipt))).toEqual({
                ...receipt,
                ...refund,
                status: "voided",
            });
            expect(
                await unitOfWork.run(({ accounts }) => accounts.findById(accountId))
            ).toMatchObject({
                refundCount: 1,
            });
        } finally {
            await close();
        }
    });

    it("keeps refunds that precede grants and advances each provider cursor monotonically", async () => {
        const { db, close } = connect(databaseUrl);
        const unitOfWork = new PgUnitOfWork(db);
        const key = { provider: "cursor-test", transactionId: "no-grant" };
        const first = new Date("2026-01-01T00:00:00Z");
        const second = new Date("2026-01-02T00:00:00Z");
        try {
            await unitOfWork.run(async ({ receipts }) => {
                expect(await receipts.voidCursor(key.provider)).toBeNull();
                await receipts.recordUnmatchedVoid(key, first);
                await receipts.recordUnmatchedVoid(key, first);
                await receipts.advanceVoidCursor(key.provider, second);
                await receipts.advanceVoidCursor(key.provider, first);
            });
            await unitOfWork.run(async ({ receipts }) => {
                expect(await receipts.hasUnmatchedVoid(key)).toBe(true);
                expect(await receipts.hasUnmatchedVoid({ ...key, provider: "different" })).toBe(
                    false
                );
                expect(await receipts.voidCursor(key.provider)).toEqual(second);
                expect(await receipts.voidCursor("different")).toBeNull();
            });
        } finally {
            await close();
        }
    });
});

describe("store", () => {
    type OfferJson = {
        id: string;
        purchased: number;
        remaining: number | null;
        available: boolean;
    };

    it("sells offers server-side, within their limit, and scores purchases in events", async () => {
        const headers = await signUp();
        const c = {
            id: (await app.inject({ method: "POST", url: "/colonies", headers })).json().id,
            headers,
        };
        const window = (
            await admin("POST", "/admin/event-windows", {
                templateId: "spend-drive",
                startsAt: iso(0),
            })
        ).json();
        const store = async (): Promise<Array<OfferJson>> =>
            (await app.inject({ method: "GET", url: `/colonies/${c.id}/store`, headers })).json()
                .offers;
        const buy = (offerId: string) =>
            app.inject({
                method: "POST",
                url: `/colonies/${c.id}/store/${offerId}/purchase`,
                headers,
            });

        expect((await store()).map((offer) => offer.id)).toEqual([
            "crate-deal",
            "speedup-pack",
            "weekend-deal",
        ]);
        expect((await buy("nope")).json().error).toBe("UNKNOWN_OFFER");
        expect((await buy("speedup-pack")).json().error).toBe("INSUFFICIENT_ITEMS");

        // The fixture's colonies start with 200 beta; crate-deal costs 100 and is limited to 2.
        const first = await buy("crate-deal");
        expect(first.statusCode).toBe(200);
        expect(first.json().items).toMatchObject({ "crate-alpha": 1 });
        expect((await buy("crate-deal")).statusCode).toBe(200);
        expect((await buy("crate-deal")).json().error).toBe("PURCHASE_LIMIT_REACHED");
        expect((await store())[0]).toMatchObject({ purchased: 2, remaining: 0, available: false });

        const reports = await inbox(c);
        expect(reports.filter((report) => report.type === "store.purchased")).toHaveLength(2);

        const events: Array<EventJson> = (
            await app.inject({ method: "GET", url: `/colonies/${c.id}/events`, headers })
        ).json().events;
        expect(events.find((event) => event.eventId === window.id)?.points).toBe(20);

        const other = await signUp();
        const otherId = (
            await app.inject({ method: "POST", url: "/colonies", headers: other })
        ).json().id;
        const foreign = await app.inject({
            method: "GET",
            url: `/colonies/${otherId}/store`,
            headers,
        });
        expect(foreign.statusCode).toBe(404);
    });

    it("credits premium rewards without a cap and accepts them as payment", async () => {
        const directory = await mkdtemp(joinPath(tmpdir(), "premium-pack-"));
        let premiumApp: FastifyInstance | undefined;
        try {
            await writeFile(
                joinPath(directory, "resources.json"),
                JSON.stringify([
                    { id: "gems", premium: true },
                    { id: "supply", starting: 5, defaultStorage: 10 },
                ])
            );
            await writeFile(joinPath(directory, "buildings.json"), "[]");
            await writeFile(
                joinPath(directory, "store.json"),
                JSON.stringify([
                    {
                        id: "earn",
                        currency: "supply",
                        price: 1,
                        reward: { resources: { gems: 1000000 } },
                    },
                    {
                        id: "spend",
                        currency: "gems",
                        price: 100,
                        reward: { resources: { supply: 20 } },
                    },
                ])
            );
            const api = await createApp({
                databaseUrl,
                contentPackDir: directory,
                authSecret: "test",
                clock,
            });
            premiumApp = api;
            const headers = await signUp(api);
            const founded = await api.inject({ method: "POST", url: "/colonies", headers });
            expect(founded.statusCode).toBe(201);
            const { id }: { id: string } = founded.json();
            const buy = (offerId: string) =>
                api.inject({
                    method: "POST",
                    url: `/colonies/${id}/store/${offerId}/purchase`,
                    headers,
                });

            const earned = await buy("earn");
            expect(earned.statusCode).toBe(200);
            expect(earned.json().resources.gems).toEqual({
                amount: 1000000,
                cap: null,
                perHour: 0,
            });
            expect((await buy("spend")).statusCode).toBe(200);

            const saved = await api.inject({ method: "GET", url: `/colonies/${id}`, headers });
            expect(saved.statusCode).toBe(200);
            expect(saved.json().resources).toEqual({
                gems: { amount: 999900, cap: null, perHour: 0 },
                supply: { amount: 10, cap: 10, perHour: 0 },
            });
        } finally {
            await premiumApp?.close();
            await rm(directory, { recursive: true, force: true });
        }
    });
});

it("persists quest progress and claims, pruning old periods only after a saved settle", async () => {
    const headers = await signUp();
    const { id }: { id: string } = (
        await app.inject({ method: "POST", url: "/colonies", headers })
    ).json();
    const count = { on: "attack.won", points: 1 };
    const reward = { resources: { beta: 5 } };
    const step = { count, target: 1, reward };
    const pack = parseContentPack({
        resources: [
            { id: "alpha", defaultStorage: 1000 },
            { id: "beta", defaultStorage: 1000 },
        ],
        buildings: [],
        quests: {
            quests: [
                { id: "daily", reset: "daily", steps: [step, step] },
                { id: "permanent", reset: "none", steps: [step] },
                { id: "next", reset: "none", after: "permanent", steps: [step] },
            ],
        },
    });
    const now = clock.now();
    const { db, close } = connect(databaseUrl);
    const unitOfWork = new PgUnitOfWork(db);
    try {
        await unitOfWork.run(async ({ colonies }) => {
            const colony = (await colonies.findByIdForUpdate(id))!;
            await colonies.update(
                recordFact(pack, colony, {
                    kind: "attack.won",
                    occurredAt: now,
                    allianceId: null,
                    groupId: null,
                    attributes: {},
                })
            );
        });

        const boundary = await unitOfWork.run(async ({ colonies }) => {
            const saved = (await colonies.findByIdForUpdate(id))!;
            expect(questStatuses(pack, saved, now)[0].steps).toMatchObject([
                { points: 1, reached: true },
                { points: 1, reached: true },
            ]);
            const daily = claimQuestStep(pack, saved, "daily", 0, now).colony;
            const permanent = claimQuestStep(pack, daily, "permanent", 0, now).colony;
            await colonies.update(permanent);
            return questStatuses(pack, permanent, now)[0].resetsAt!;
        });

        clock.advance((boundary.getTime() - now.getTime()) / 1000 + 2 * SECONDS_PER_DAY);
        expect((await prune()).json().questProgress).toBe(0);

        await unitOfWork.run(async ({ colonies }) => {
            const saved = (await colonies.findByIdForUpdate(id))!;
            const settled = settle(pack, saved, clock.now());
            expect(settled.reports).toMatchObject([
                {
                    type: "quest.rewarded",
                    at: boundary,
                    payload: { questId: "daily", steps: [1], reward },
                },
            ]);
            await colonies.update(settled);
        });

        expect((await prune()).json().questProgress).toBe(1);
        const saved = await unitOfWork.run(({ colonies }) => colonies.findById(id));
        expect(questStatuses(pack, saved!, clock.now())).toMatchObject([
            {
                steps: [
                    { points: 0, claimed: false },
                    { points: 0, claimed: false },
                ],
            },
            { steps: [{ points: 1, claimed: true }] },
            { locked: false },
        ]);
    } finally {
        await close();
    }
});

it("lists and claims quests, opens an activity chest, and auto-delivers at reset", async () => {
    const headers = await signUp();
    const { id }: { id: string } = (
        await app.inject({ method: "POST", url: "/colonies", headers })
    ).json();
    const path = `/colonies/${id}/quests`;
    const list = async () => {
        const response = await app.inject({ method: "GET", url: path, headers });
        expect(response.statusCode).toBe(200);
        return response.json().quests;
    };
    const claim = (questId: string, step: number, owner = headers) =>
        app.inject({
            method: "POST",
            url: `${path}/${questId}/claim`,
            headers: owner,
            payload: { step },
        });
    const other = await signUp();
    expect((await app.inject({ method: "GET", url: path })).statusCode).toBe(401);
    expect((await app.inject({ method: "GET", url: path, headers: other })).statusCode).toBe(404);
    expect((await claim("daily-drills", 0, other)).statusCode).toBe(404);
    expect((await claim("missing", 0)).json().error).toBe("UNKNOWN_QUEST");
    expect((await claim("daily-drills", 99)).json().error).toBe("UNKNOWN_STEP");
    expect((await claim("daily-drills", -1)).statusCode).toBe(400);
    expect((await claim("daily-drills", 0)).json().error).toBe("QUEST_LOCKED");
    expect((await claim("supply-check", 0)).json().error).toBe("STEP_NOT_REACHED");

    expect(
        (
            await app.inject({
                method: "POST",
                url: `/colonies/${id}/builds`,
                headers,
                payload: { buildingId: "storehouse" },
            })
        ).statusCode
    ).toBe(201);
    clock.advance(600);
    expect((await list())[0]).toMatchObject({ locked: true });
    expect((await claim("supply-check", 0)).statusCode).toBe(200);
    expect((await claim("daily-drills", 0)).json().error).toBe("STEP_NOT_REACHED");
    expect(
        (
            await app.inject({
                method: "POST",
                url: `/colonies/${id}/training`,
                headers,
                payload: { unitId: "unit-a", count: 5 },
            })
        ).statusCode
    ).toBe(201);
    clock.advance(150);

    const [drills] = await list();
    expect(drills).toMatchObject({
        questId: "daily-drills",
        reset: "daily",
        locked: false,
        steps: [
            { points: 5, reached: true, claimed: false },
            { points: 5, reached: true, claimed: false },
        ],
    });
    const attempts = await Promise.all([claim("daily-drills", 0), claim("daily-drills", 0)]);
    expect(
        attempts.map((response) => response.statusCode).toSorted((left, right) => left - right)
    ).toEqual([200, 409]);
    expect(attempts.find((response) => response.statusCode === 409)?.json().error).toBe(
        "ALREADY_CLAIMED"
    );
    expect(attempts.find((response) => response.statusCode === 200)?.json()).toMatchObject({
        items: { "crate-alpha": 1 },
        quest: { questId: "daily-drills" },
    });
    const [, chest] = await list();
    expect(chest.steps[0]).toMatchObject({ points: 10, reached: true, claimed: false });
    expect((await claim("daily-chests", 0)).statusCode).toBe(200);

    clock.advance((Date.parse(drills.resetsAt) - clock.now().getTime()) / 1000);
    expect(await list()).toMatchObject([
        {
            locked: false,
            periodStart: drills.resetsAt,
            steps: [
                { points: 0, claimed: false },
                { points: 0, claimed: false },
            ],
        },
        { steps: [{ points: 0, claimed: false }] },
        { steps: [{ claimed: true }] },
    ]);
    const reports = await inbox({ id, headers });
    expect(reports.filter((report) => report.type === "quest.rewarded")).toMatchObject([
        {
            at: drills.resetsAt,
            payload: { questId: "daily-drills", steps: [1], reward: { resources: { beta: 20 } } },
        },
    ]);
    expect(await inbox({ id, headers })).toEqual(reports);
});

describe("receipts", () => {
    const receiptClock = new FakeClock();
    const fakeReceipts = new FakeReceiptProvider();
    const productId = "starter.pack";
    const windowSeconds = 120;
    const reward = { resources: { alpha: 600, gems: 2500 }, items: { "crate-alpha": 2 } };
    let receiptApp: FastifyInstance;
    let directory: string;

    function appConfig(
        fake: string | undefined,
        play?: { packageName?: string; serviceAccountKeyPath?: string }
    ) {
        vi.stubEnv("DATABASE_URL", databaseUrl);
        vi.stubEnv("CONTENT_PACK", directory);
        vi.stubEnv("RECEIPTS_FAKE", fake);
        vi.stubEnv("GOOGLE_PLAY_PACKAGE_NAME", play?.packageName);
        vi.stubEnv("GOOGLE_PLAY_SERVICE_ACCOUNT_KEY", play?.serviceAccountKeyPath);
        try {
            return {
                ...appConfigFromEnvironment(),
                authSecret: "receipts",
                adminToken: "receipts-admin",
                maintenanceToken: "receipt-maintenance",
                clock: receiptClock,
                logger: false,
            };
        } finally {
            vi.unstubAllEnvs();
        }
    }

    beforeAll(async () => {
        directory = await largerMapPack();
        const resources = JSON.parse(await readFile(joinPath(directory, "resources.json"), "utf8"));
        const receiptEvent = {
            durationSeconds: windowSeconds,
            rules: [
                { on: "receipt.granted", points: { per: "amounts.gems", each: 100, points: 2 } },
            ],
            tiers: [{ points: 50, reward: { resources: { gems: 60 } } }],
        };
        await Promise.all([
            writeFile(
                joinPath(directory, "store.json"),
                JSON.stringify([
                    {
                        id: "gem-spend",
                        currency: "gems",
                        price: 2400,
                        reward: { items: { "war-banner": 1 } },
                    },
                ])
            ),
            writeFile(
                joinPath(directory, "resources.json"),
                JSON.stringify([...resources, { id: "gems", premium: true }])
            ),
            writeFile(
                joinPath(directory, "products.json"),
                JSON.stringify([{ id: productId, reward }])
            ),
            writeFile(
                joinPath(directory, "events.json"),
                JSON.stringify([
                    {
                        ...receiptEvent,
                        id: "receipt-event",
                        settleSeconds: 300,
                        allianceTiers: [{ points: 50, reward: { resources: { gems: 70 } } }],
                    },
                    { ...receiptEvent, id: "immediate-receipt-event" },
                ])
            ),
            writeFile(
                joinPath(directory, "quests.json"),
                JSON.stringify({
                    quests: [
                        {
                            id: "receipt-quest",
                            reset: "daily",
                            steps: [
                                {
                                    count: { on: "receipt.granted", points: 3 },
                                    target: 3,
                                    reward: { resources: { gems: 80 } },
                                },
                            ],
                        },
                    ],
                })
            ),
        ]);
        receiptApp = await createApp(appConfig("1"), fakeReceipts);
    });

    afterAll(async () => {
        await receiptApp?.close();
        if (directory) {
            await rm(directory, { recursive: true, force: true });
        }
    });

    async function buyer(api = receiptApp) {
        const account = await api.inject({
            method: "POST",
            url: "/accounts",
            payload: { name: "buyer" },
        });
        expect(account.statusCode).toBe(201);
        const { accountId, token } = account.json<{ accountId: string; token: string }>();
        const headers = { authorization: `Bearer ${token}` };
        const founded = await api.inject({ method: "POST", url: "/colonies", headers });
        expect(founded.statusCode).toBe(201);
        const { id } = founded.json<{ id: string }>();
        return { id, accountId, headers };
    }

    function submit(
        api: FastifyInstance,
        colony: Pick<Awaited<ReturnType<typeof buyer>>, "id" | "headers">,
        receipt: unknown,
        provider = "fake"
    ) {
        return api.inject({
            method: "POST",
            url: `/colonies/${colony.id}/receipts`,
            headers: colony.headers,
            payload: { provider, receipt },
        });
    }

    function reconcile(api = receiptApp) {
        return api.inject({
            method: "POST",
            url: "/maintenance/prune",
            headers: { authorization: "Bearer receipt-maintenance" },
        });
    }

    it("claws back a spent grant once after a pack change and restores repaid debt on a second void", async () => {
        const colony = await buyer();
        const purchase = { transactionId: `void:${colony.id}`, productId };
        const grant = await submit(receiptApp, colony, purchase);
        expect(grant.statusCode).toBe(200);
        const request = (api: FastifyInstance, path: string, method: "GET" | "POST" = "GET") =>
            api.inject({ method, url: `/colonies/${colony.id}${path}`, headers: colony.headers });
        expect((await request(receiptApp, "/store/gem-spend/purchase", "POST")).statusCode).toBe(
            200
        );
        expect((await request(receiptApp, "/items/crate-alpha/use", "POST")).statusCode).toBe(200);

        const changed = await mkdtemp(joinPath(tmpdir(), "refund-products-"));
        await cp(directory, changed, { recursive: true });
        await writeFile(
            joinPath(changed, "products.json"),
            JSON.stringify([
                {
                    id: productId,
                    reward: { resources: { gems: 100 }, items: { "crate-alpha": 9 } },
                },
            ])
        );
        const restarted = await createApp(
            { ...appConfig("1"), contentPackDir: changed },
            fakeReceipts
        );
        const { db, close } = connect(databaseUrl);
        const unitOfWork = new PgUnitOfWork(db);
        try {
            fakeReceipts.void(purchase.transactionId, receiptClock.now());
            const passes = await Promise.all([reconcile(restarted), reconcile(restarted)]);
            expect(passes.map((response) => response.statusCode)).toEqual([200, 200]);
            const refundedCounts = passes.map(
                (response) => response.json<{ refundedReceipts: number }>().refundedReceipts
            );
            expect(refundedCounts.toSorted((left, right) => left - right)).toEqual([0, 1]);
            expect((await request(restarted, "")).json()).toMatchObject({
                resources: { alpha: { amount: 500 }, gems: { amount: 0 } },
                debt: { gems: 2400 },
                items: { "war-banner": 1 },
            });
            expect((await request(restarted, "")).json().items).not.toHaveProperty("crate-alpha");
            expect((await submit(restarted, colony, purchase)).json()).toEqual({
                ...grant.json(),
                status: "voided",
            });
            expect(
                await unitOfWork.run(({ receipts }) =>
                    receipts.find({ ...purchase, provider: "fake" })
                )
            ).toMatchObject({
                unrecoveredItems: { "crate-alpha": 1 },
            });

            const repayment = { ...purchase, transactionId: `repayment:${colony.id}` };
            expect((await submit(receiptApp, colony, repayment)).json().amounts.gems).toBe(100);
            expect((await request(restarted, "")).json().debt).toEqual({});
            fakeReceipts.void(repayment.transactionId, receiptClock.now());
            expect((await reconcile(restarted)).json().refundedReceipts).toBe(1);
            expect((await request(restarted, "")).json().debt).toEqual({ gems: 2400 });
            expect(
                await unitOfWork.run(({ accounts }) => accounts.findById(colony.accountId))
            ).toMatchObject({
                refundCount: 2,
            });
        } finally {
            await close();
            await restarted.close();
            await rm(changed, { recursive: true, force: true });
        }
    });

    it("grants and scores a verified transaction once across concurrent retries", async () => {
        const colony = await buyer();
        const grantedAt = receiptClock.now().toISOString();
        const event = await receiptApp.inject({
            method: "POST",
            url: "/admin/event-windows",
            headers: { authorization: "Bearer receipts-admin" },
            payload: { templateId: "receipt-event", startsAt: grantedAt },
        });
        expect(event.statusCode).toBe(201);
        const { id: windowId } = event.json<{ id: string }>();
        const receipt = {
            transactionId: `simultaneous:${colony.id}`,
            productId,
            accountId: colony.accountId,
        };

        const responses = await Promise.all([
            submit(receiptApp, colony, receipt),
            submit(receiptApp, colony, receipt),
        ]);
        const original = {
            provider: "fake",
            transactionId: receipt.transactionId,
            productId,
            status: "granted",
            grantedAt,
            amounts: { alpha: 500, gems: 2500 },
            items: { "crate-alpha": 2 },
        };
        for (const response of responses) {
            expect(response.statusCode).toBe(200);
            expect(response.json()).toEqual(original);
        }

        receiptClock.advance(1);
        const replay = await submit(receiptApp, colony, receipt);
        expect(replay.statusCode).toBe(200);
        expect(replay.json()).toEqual(original);

        const read = (path: string) =>
            receiptApp.inject({ url: `/colonies/${colony.id}${path}`, headers: colony.headers });
        expect((await read("")).json()).toMatchObject({
            resources: { alpha: { amount: 1000 }, gems: { amount: 2500, cap: null } },
            items: { "crate-alpha": 2 },
        });
        const events = (await read("/events")).json<{ events: Array<EventJson> }>().events;
        expect(events.find((entry) => entry.eventId === windowId)?.points).toBe(50);
        expect((await read("/quests")).json()).toMatchObject({
            quests: [{ questId: "receipt-quest", steps: [{ points: 3 }] }],
        });

        const { db, close } = connect(databaseUrl);
        try {
            const saved = await new PgUnitOfWork(db).run(({ receipts }) => receipts.find(original));
            expect(saved).toMatchObject({
                ...original,
                grantedAt: new Date(grantedAt),
                accountId: colony.accountId,
                colonyId: colony.id,
                questProgress: [
                    {
                        questId: "receipt-quest",
                        periodStart: new Date("2026-01-01T00:00:00Z"),
                        points: { 0: 3 },
                    },
                ],
            });
            expect(saved?.eventPoints).toContainEqual({ windowId, personalPoints: 50 });
        } finally {
            await close();
        }
    });

    it("recovers delivered tier copies, including from former members, without touching a frozen leaderboard", async () => {
        receiptClock.advance(windowSeconds);
        const payer = await buyer();
        const teammate = await buyer();
        const request = (
            colony: typeof payer,
            method: "POST" | "GET",
            path: string,
            payload?: object
        ) =>
            receiptApp.inject({
                method,
                url: `/colonies/${colony.id}${path}`,
                headers: colony.headers,
                payload,
            });
        const foundedAlliance = await request(payer, "POST", "/alliance", {
            name: uniqueName("refund tier"),
        });
        expect(foundedAlliance.statusCode).toBe(201);
        const allianceId = foundedAlliance.json().id;
        expect(
            (await request(teammate, "POST", "/alliance/request", { allianceId })).statusCode
        ).toBe(200);
        expect(
            (await request(payer, "POST", "/alliance/approve", { colonyId: teammate.id }))
                .statusCode
        ).toBe(200);
        receiptClock.advance(1);

        const window = async (templateId: string) => {
            const response = await receiptApp.inject({
                method: "POST",
                url: "/admin/event-windows",
                headers: { authorization: "Bearer receipts-admin" },
                payload: { templateId, startsAt: receiptClock.now().toISOString() },
            });
            expect(response.statusCode).toBe(201);
            return response.json<{ id: string }>().id;
        };
        const mutable = await window("receipt-event");
        const frozen = await window("immediate-receipt-event");
        const purchase = { transactionId: `scored-void:${payer.id}`, productId };
        expect((await submit(receiptApp, payer, purchase)).statusCode).toBe(200);
        expect(
            (await request(payer, "POST", `/events/${frozen}/claim`, { tier: 0 })).statusCode
        ).toBe(200);
        expect(
            (
                await request(teammate, "POST", `/events/${mutable}/claim`, {
                    tier: 0,
                    scope: "alliance",
                })
            ).statusCode
        ).toBe(200);
        expect(
            (await request(payer, "POST", "/quests/receipt-quest/claim", { step: 0 })).statusCode
        ).toBe(200);
        receiptClock.advance(1);
        expect((await request(teammate, "POST", "/alliance/leave")).statusCode).toBe(200);

        receiptClock.advance(windowSeconds - 1);
        const board = (windowId: string, scope = "personal") =>
            receiptApp.inject({
                url: `/events/${windowId}/leaderboard?scope=${scope}`,
                headers: payer.headers,
            });
        const final = (await board(frozen)).json();
        expect(final).toMatchObject({ final: true, entries: [{ id: payer.id, points: 50 }] });
        await request(payer, "GET", "/quests");
        await request(teammate, "GET", "/quests");
        expect((await request(payer, "GET", "")).json().resources.gems.amount).toBe(2770);
        expect((await request(teammate, "GET", "")).json().resources.gems.amount).toBe(70);
        expect((await board(mutable, "alliance")).json()).toMatchObject({
            entries: [{ id: allianceId, points: 50 }],
        });

        fakeReceipts.void(purchase.transactionId, receiptClock.now());
        expect((await reconcile()).json().refundedReceipts).toBe(1);
        expect((await board(mutable)).json()).toMatchObject({ final: false, entries: [] });
        expect((await board(mutable, "alliance")).json()).toMatchObject({
            final: false,
            entries: [],
        });
        expect((await board(frozen)).json()).toEqual(final);
        expect((await request(teammate, "GET", "")).json().resources.gems.amount).toBe(0);
        expect((await request(payer, "GET", "")).json().resources.gems.amount).toBe(60);
        expect((await request(payer, "GET", "/quests")).json()).toMatchObject({
            quests: [{ steps: [{ points: 0, reached: false, claimed: false }] }],
        });
    });

    it("rejects a purchase voided before its first grant, including a void on the cursor boundary", async () => {
        const colony = await buyer();
        expect((await reconcile()).statusCode).toBe(200);
        const purchase = { transactionId: `unmatched:${colony.id}`, productId };
        fakeReceipts.void(purchase.transactionId, receiptClock.now());
        expect((await reconcile()).json().refundedReceipts).toBe(0);
        const rejected = await submit(receiptApp, colony, purchase);
        expect(rejected.statusCode).toBe(409);
        expect(rejected.json()).toMatchObject({ error: "RECEIPT_VOIDED" });
        const { db, close } = connect(databaseUrl);
        try {
            expect(
                await new PgUnitOfWork(db).run(({ accounts }) =>
                    accounts.findById(colony.accountId)
                )
            ).toMatchObject({ refundCount: 0 });
        } finally {
            await close();
        }
    });

    it("can earn a revoked tier and quest step again while the same window and period are open", async () => {
        const colony = await buyer();
        const event = await receiptApp.inject({
            method: "POST",
            url: "/admin/event-windows",
            headers: { authorization: "Bearer receipts-admin" },
            payload: { templateId: "receipt-event", startsAt: receiptClock.now().toISOString() },
        });
        expect(event.statusCode).toBe(201);
        const claim = (path: string, payload: object) =>
            receiptApp.inject({
                method: "POST",
                url: `/colonies/${colony.id}${path}`,
                headers: colony.headers,
                payload,
            });
        const tier = () => claim(`/events/${event.json().id}/claim`, { tier: 0 });
        const step = () => claim("/quests/receipt-quest/claim", { step: 0 });
        const purchase = { transactionId: `first:${colony.id}`, productId };
        expect((await submit(receiptApp, colony, purchase)).statusCode).toBe(200);
        expect((await tier()).json().resources.gems).toBe(60);
        expect((await step()).json().resources.gems).toBe(80);

        fakeReceipts.void(purchase.transactionId, receiptClock.now());
        expect((await reconcile()).json().refundedReceipts).toBe(1);
        expect((await tier()).json().error).toBe("TIER_NOT_REACHED");
        expect((await step()).json().error).toBe("STEP_NOT_REACHED");

        expect(
            (
                await submit(receiptApp, colony, {
                    ...purchase,
                    transactionId: `second:${colony.id}`,
                })
            ).statusCode
        ).toBe(200);
        expect((await tier()).json().resources.gems).toBe(60);
        expect((await step()).json().resources.gems).toBe(80);
    });

    it("rejects disabled providers, malformed receipts, and foreign bindings", async () => {
        const colony = await buyer();
        const other = await buyer();
        const receipt = {
            transactionId: `binding:${colony.id}`,
            productId,
            accountId: other.accountId,
        };
        expect(appConfig("true").receiptsFake).toBe(false);
        const disabled = await createApp(
            appConfig(undefined, { serviceAccountKeyPath: "unused.json" })
        );
        try {
            const rejected = await submit(disabled, colony, receipt);
            expect(rejected.statusCode).toBe(400);
            expect(rejected.json()).toMatchObject({ error: "UNKNOWN_RECEIPT_PROVIDER" });
            const playRejected = await submit(
                disabled,
                colony,
                { productId, purchaseToken: "play-token" },
                "google-play"
            );
            expect(playRejected.statusCode).toBe(400);
            expect(playRejected.json()).toEqual({
                error: "UNKNOWN_RECEIPT_PROVIDER",
                message: 'receipt provider "google-play" is not enabled',
            });
            const pass = await reconcile(disabled);
            expect(pass.statusCode).toBe(200);
            expect(pass.json()).toMatchObject({ refundedReceipts: 0 });
        } finally {
            await disabled.close();
        }

        const cases = [
            {
                response: await submit(receiptApp, colony, undefined),
                status: 400,
                code: "BAD_REQUEST",
            },
            {
                response: await submit(receiptApp, colony, receipt, "google-play"),
                status: 400,
                code: "UNKNOWN_RECEIPT_PROVIDER",
            },
            {
                response: await submit(
                    receiptApp,
                    { ...colony, headers: { authorization: "" } },
                    receipt
                ),
                status: 401,
                code: "UNAUTHORIZED",
            },
            {
                response: await submit(receiptApp, colony, { productId }),
                status: 400,
                code: "INVALID_RECEIPT",
            },
            {
                response: await submit(receiptApp, colony, receipt),
                status: 401,
                code: "RECEIPT_ACCOUNT_MISMATCH",
            },
            {
                response: await submit(
                    receiptApp,
                    { id: other.id, headers: colony.headers },
                    { ...receipt, accountId: colony.accountId }
                ),
                status: 404,
                code: "NOT_FOUND",
            },
        ];
        for (const { response, status, code } of cases) {
            expect(response.statusCode).toBe(status);
            expect(response.json()).toMatchObject({ error: code });
        }
        expect((await submit(receiptApp, other, receipt)).statusCode).toBe(200);
    });

    it("does not grant or expose a receipt to a second account racing for the same transaction", async () => {
        const first = await buyer();
        const second = await buyer();
        const receipt = { transactionId: `race:${first.id}`, productId };
        const attempts = await Promise.all([
            submit(receiptApp, first, receipt),
            submit(receiptApp, second, receipt),
        ]);
        expect(
            attempts.map((response) => response.statusCode).toSorted((left, right) => left - right)
        ).toEqual([200, 401]);
        const loser = attempts[0].statusCode === 401 ? first : second;
        const replay = await submit(receiptApp, loser, receipt);
        expect(replay.statusCode).toBe(401);
        expect(replay.json()).toMatchObject({ error: "RECEIPT_ACCOUNT_MISMATCH" });
        const state = await receiptApp.inject({
            url: `/colonies/${loser.id}`,
            headers: loser.headers,
        });
        expect(state.json()).toMatchObject({ resources: { gems: { amount: 0 } } });
        expect(state.json().items).toEqual({});
    });

    it("accepts a previously unknown product after a pack fix and replays removed products", async () => {
        const colony = await buyer();
        const existing = { transactionId: `old:${colony.id}`, productId };
        const original = await submit(receiptApp, colony, existing);
        expect(original.statusCode).toBe(200);

        const pending = { transactionId: `new:${colony.id}`, productId: "added.pack" };
        const rejected = await submit(receiptApp, colony, pending);
        expect(rejected.statusCode).toBe(400);
        expect(rejected.json()).toMatchObject({ error: "UNKNOWN_PRODUCT" });

        const fixedDirectory = await mkdtemp(joinPath(tmpdir(), "fixed-receipt-pack-"));
        let fixedApp: FastifyInstance | undefined;
        try {
            await cp(directory, fixedDirectory, { recursive: true });
            await writeFile(
                joinPath(fixedDirectory, "products.json"),
                JSON.stringify([{ id: pending.productId, reward: { resources: { gems: 15 } } }])
            );
            fixedApp = await createApp({ ...appConfig("1"), contentPackDir: fixedDirectory });

            const replay = await submit(fixedApp, colony, existing);
            expect(replay.statusCode).toBe(200);
            expect(replay.json()).toEqual(original.json());
            const granted = await submit(fixedApp, colony, pending);
            expect(granted.statusCode).toBe(200);
            expect(granted.json()).toMatchObject({ status: "granted", amounts: { gems: 15 } });
        } finally {
            await fixedApp?.close();
            await rm(fixedDirectory, { recursive: true, force: true });
        }
    });

    it("registers Google Play from env, grants once, and resumes paging after a failed poll", async () => {
        let accountId = "";
        let orderId = "";
        let failPage = true;
        const voidsPath = `${purchasesPath}/voidedpurchases`;
        const play = await startGooglePlayStub(({ url }) => {
            if (url.pathname === "/token") {
                return { body: { access_token: "play-token", expires_in: 3600 } };
            }
            if (url.pathname === `${purchasesPath}/products/starter.pack/tokens/purchase-token`) {
                return {
                    body: { orderId, purchaseState: 0, obfuscatedExternalAccountId: accountId },
                };
            }
            if (url.pathname !== voidsPath) {
                return { status: 404, body: {} };
            }
            if (url.searchParams.has("token")) {
                return failPage ? { status: 503, body: {} } : { body: {} };
            }
            return {
                body: {
                    voidedPurchases: [
                        { orderId, voidedTimeMillis: String(receiptClock.now().getTime()) },
                    ],
                    tokenPagination: { nextPageToken: "page-2" },
                },
            };
        });
        let playApp: FastifyInstance | undefined;
        try {
            const config = appConfig(undefined, play.config);
            const { endpoints, ...envConfig } = play.config;
            expect(config.googlePlay).toEqual(envConfig);
            playApp = await createApp({ ...config, googlePlay: { ...envConfig, endpoints } });
            const colony = await buyer(playApp);
            accountId = colony.accountId;
            orderId = `GPA.${accountId}`;
            const receipt = { productId, purchaseToken: "purchase-token" };
            const first = await submit(playApp, colony, receipt, "google-play");
            expect(first.statusCode).toBe(200);
            expect(first.json()).toMatchObject({
                transactionId: orderId,
                status: "granted",
                amounts: { gems: 2500 },
            });
            expect((await reconcile(playApp)).statusCode).toBe(500);
            const replay = await submit(playApp, colony, receipt, "google-play");
            expect(replay.statusCode).toBe(200);
            expect(replay.json()).toEqual(first.json());

            failPage = false;
            const recovered = await reconcile(playApp);
            expect(recovered.statusCode).toBe(200);
            expect(recovered.json()).toMatchObject({ refundedReceipts: 1 });
            const voided = await submit(playApp, colony, receipt, "google-play");
            expect(voided.statusCode).toBe(200);
            expect(voided.json()).toEqual({ ...first.json(), status: "voided" });
            const state = await playApp.inject({
                url: `/colonies/${colony.id}`,
                headers: colony.headers,
            });
            expect(state.json()).toMatchObject({ resources: { gems: { amount: 0 } } });

            const repeated = await reconcile(playApp);
            expect(repeated.statusCode).toBe(200);
            expect(repeated.json()).toMatchObject({ refundedReceipts: 0 });
            const starts = play.requests.filter(
                ({ url }) => url.pathname === voidsPath && !url.searchParams.has("token")
            );
            expect(starts.map(({ url }) => url.searchParams.get("startTime"))).toEqual([
                null,
                null,
                String(receiptClock.now().getTime()),
            ]);
        } finally {
            await playApp?.close();
            await play.close();
        }
    });
});
