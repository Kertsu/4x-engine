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

    it("rejects insufficient resources", async () => {
        const headers = await signUp();
        const id = (await app.inject({ method: "POST", url: "/colonies", headers })).json().id;
        await app.inject({
            method: "POST",
            url: `/colonies/${id}/builds`,
            headers,
            payload: { buildingId: "alpha-producer" },
        });
        clock.advance(60);
        // level 3 costs 400 alpha / 200 beta; only 150 beta left
        const res = await app.inject({
            method: "POST",
            url: `/colonies/${id}/builds`,
            headers,
            payload: { buildingId: "alpha-producer" },
        });
        expect(res.json().error).toBe("INSUFFICIENT_RESOURCES");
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
