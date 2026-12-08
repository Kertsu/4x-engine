import { fileURLToPath } from "node:url";

import { PostgreSqlContainer, type StartedPostgreSqlContainer } from "@testcontainers/postgresql";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { createApp } from "../src/app.js";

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
const clock = new FakeClock();

beforeAll(async () => {
    let url = process.env.TEST_DATABASE_URL;
    if (!url) {
        container = await new PostgreSqlContainer("postgres:17-alpine").start();
        url = container.getConnectionUri();
    }
    app = await createApp({
        databaseUrl: url,
        contentPackDir: fileURLToPath(new URL("../../../content/fixture", import.meta.url)),
        authSecret: "test",
        clock,
    });
}, 120_000);

afterAll(async () => {
    await app?.close();
    await container?.stop();
});

async function signUp() {
    const res = await app.inject({ method: "POST", url: "/accounts", payload: { name: "tester" } });
    expect(res.statusCode).toBe(201);
    return { authorization: `Bearer ${res.json().token}` };
}

describe("colony flow against Postgres", () => {
    it("founds, produces, builds and completes lazily", async () => {
        const headers = await signUp();
        const founded = await app.inject({ method: "POST", url: "/colonies", headers });
        expect(founded.statusCode).toBe(201);
        const id = founded.json().id;
        expect(founded.json().resources.alpha.amount).toBe(500);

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
        expect(build.json().buildQueue.targetLevel).toBe(2);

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
        expect(after.buildQueue).toBeNull();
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
        expect(started.json().trainingQueue).toMatchObject({ unitId: "unit-a", count: 2 });
        expect((await train({ unitId: "unit-a", count: 1 })).json().error).toBe("TRAINING_BUSY");

        clock.advance(60);
        const view = (await app.inject({ method: "GET", url: `/colonies/${id}`, headers })).json();
        expect(view.units).toEqual({ "unit-a": 2 });
        expect(view.trainingQueue).toBeNull();
    });

    it("sends a march, fights on arrival and settles survivors and reward on return", async () => {
        const headers = await signUp();
        const id = (await app.inject({ method: "POST", url: "/colonies", headers })).json().id;
        const march = (payload: object) =>
            app.inject({ method: "POST", url: `/colonies/${id}/marches`, headers, payload });
        const get = async () =>
            (await app.inject({ method: "GET", url: `/colonies/${id}`, headers })).json();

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
        expect((await get()).units).toEqual({ "unit-a": 3 });

        expect(
            (await march({ encounterId: "nope", level: 1, army: { "unit-a": 1 } })).json().error
        ).toBe("UNKNOWN_ENCOUNTER");
        expect(
            (await march({ encounterId: "encounter-a", level: 1, army: { nope: 1 } })).json().error
        ).toBe("UNKNOWN_UNIT");
        const zero = await march({ encounterId: "encounter-a", level: 1, army: { "unit-a": 0 } });
        expect(zero.statusCode).toBe(400);
        expect(zero.json().error).toBe("INVALID_COUNT");
        expect((await march({ encounterId: "encounter-a", level: 1 })).statusCode).toBe(400);
        expect(
            (await march({ encounterId: "encounter-a", level: 4, army: { "unit-a": 1 } })).json()
                .error
        ).toBe("INVALID_LEVEL");
        const tooMany = await march({
            encounterId: "encounter-a",
            level: 1,
            army: { "unit-a": 4 },
        });
        expect(tooMany.statusCode).toBe(409);
        // The storehouse grants marchSize 3.
        expect(tooMany.json().error).toBe("MARCH_SIZE_EXCEEDED");
        const none = await march({ encounterId: "encounter-a", level: 1, army: { "unit-c": 1 } });
        expect(none.statusCode).toBe(409);
        expect(none.json().error).toBe("INSUFFICIENT_UNITS");

        const sent = await march({ encounterId: "encounter-a", level: 1, army: { "unit-a": 3 } });
        expect(sent.statusCode).toBe(201);
        expect(sent.json().units).toEqual({ "unit-a": 0 });
        expect(sent.json().marchLimit).toBe(1);
        expect(sent.json().marchSize).toBe(3);
        expect(sent.json().marches).toHaveLength(1);
        expect(sent.json().marches[0]).toMatchObject({
            encounterId: "encounter-a",
            level: 1,
            army: { "unit-a": 3 },
            phase: "outbound",
            result: null,
        });
        const busy = await march({ encounterId: "encounter-a", level: 1, army: { "unit-a": 1 } });
        expect(busy.json().error).toBe("MARCH_LIMIT_REACHED");

        clock.advance(60);
        const arrived = (await get()).marches[0];
        expect(arrived.phase).toBe("returning");
        expect(arrived.result.winner).toBe("attacker");
        const before = (await get()).resources.alpha.amount;

        clock.advance(60);
        const home = await get();
        expect(home.marches[0].phase).toBe("done");
        expect(home.units["unit-a"]).toBe(3 - arrived.result.attackerLosses["unit-a"]);
        // 60 s of production plus the 300 reward.
        expect(home.resources.alpha.amount).toBeGreaterThanOrEqual(before + 300);
        expect(home.resources.beta.amount).toBeGreaterThanOrEqual(240);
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
