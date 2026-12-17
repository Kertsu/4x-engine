import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, beforeEach, expect, it, onTestFinished, vi } from "vitest";

import type { AppConfig } from "../src/app.js";
import { fixturePack } from "./content-packs.js";
import { spawnServer } from "./server-process.js";
import { createApp } from "./test-app.js";
import { startPostgres, startProxy } from "./test-database.js";

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

let postgres: Awaited<ReturnType<typeof startPostgres>>;
let databaseUrl: string;

beforeAll(async () => {
    postgres = await startPostgres();
}, 120_000);

afterAll(() => postgres?.stop());

beforeEach(async () => {
    databaseUrl = await postgres.createDatabase();
});

/** A server on the fixture pack, closed when the test ends. */
async function startApp(config: Partial<AppConfig> = {}): Promise<FastifyInstance> {
    const app = await createApp({
        databaseUrl,
        contentPackDir: fixturePack,
        authSecret: "test",
        ...config,
    });
    onTestFinished(() => app.close());

    return app;
}

it("answers both without a session, also while the database hangs", async () => {
    const proxy = await startProxy(databaseUrl);
    const app = await startApp({ databaseUrl: proxy.url });

    proxy.freeze();

    const health = await app.inject({ method: "GET", url: "/health" });
    expect(health.statusCode).toBe(200);
    expect(health.json()).toEqual({ status: "ok" });
    const ready = await app.inject({ method: "GET", url: "/ready" });
    expect(ready.statusCode).toBe(200);
    expect(ready.json()).toEqual({ status: "ready" });
    proxy.thaw();
});

it("answers both with 503 once the server stops", async () => {
    const app = await startApp();

    const closed = app.close();
    const health = await app.inject({ method: "GET", url: "/health" });
    const ready = await app.inject({ method: "GET", url: "/ready" });
    await closed;

    expect(health.statusCode).toBe(503);
    expect(ready.statusCode).toBe(503);
});

it("doesn't log their calls", async () => {
    const server = spawnServer(databaseUrl);
    const url = await server.listening();

    expect((await fetch(`${url}/health`)).status).toBe(200);
    expect((await fetch(`${url}/ready`)).status).toBe(200);
    expect((await fetch(`${url}/time`)).status).toBe(401);

    // The last call is logged, so the ones before it would be in the output by now.
    await vi.waitUntil(() => server.output().includes('"url":"/time"'), { timeout: 20_000 });
    expect(server.output()).not.toContain("/health");
    expect(server.output()).not.toContain("/ready");
}, 120_000);
