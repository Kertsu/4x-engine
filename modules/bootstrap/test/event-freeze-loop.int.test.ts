import { connect } from "@4x-engine/persistence";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, expect, it, vi } from "vitest";

import { createAccount } from "./accounts.js";
import { fixturePack } from "./content-packs.js";
import { createApp } from "./test-app.js";
import { startPostgres, WAIT } from "./test-database.js";

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

let now = new Date("2026-01-01T00:00:00Z");
let postgres: Awaited<ReturnType<typeof startPostgres>>;
let connection: ReturnType<typeof connect>;
let app: FastifyInstance;

beforeAll(async () => {
    postgres = await startPostgres();
    const databaseUrl = await postgres.createDatabase();
    app = await createApp({
        databaseUrl,
        authSecret: "test",
        contentPackDir: fixturePack,
        clock: { now: () => now },
        adminToken: "admin",
        // As often as a test can wait for it, on real timers.
        eventFreezePollMs: 20,
    });
    connection = connect(databaseUrl);
}, 120_000);

afterAll(async () => {
    await app?.close();
    await connection?.close();
    await postgres?.stop();
});

it("freezes a window and makes its prizes on time with nobody reading", async () => {
    const { headers } = await createAccount(app);
    const base = (await app.inject({ method: "POST", url: "/bases", headers })).json();
    const window = (
        await app.inject({
            method: "POST",
            url: "/admin/event-windows",
            headers: { authorization: "Bearer admin", "x-admin-actor": "operator" },
            payload: { templateId: "gather-race", startsAt: now.toISOString() },
        })
    ).json();
    await connection.db.execute(`
        insert into event_progress (base_id, window_id, points, reached_at, delivered)
        values ('${base.id}', '${window.id}', 7, '${now.toISOString()}', false)
    `);
    const prizes = async () =>
        (
            await connection.db.execute<{ base_id: string }>(
                `select base_id from prizes where source_id = '${window.id}'`
            )
        ).rows;

    // Ended an hour ago, and gather-race settles for a minute.
    now = new Date(Date.parse(window.endsAt) + 3600_000);
    await expect.poll(prizes, WAIT).toEqual([{ base_id: base.id }]);
    expect((await app.inject({ url: `/bases/${base.id}`, headers })).json().unclaimedPrizes).toBe(
        1
    );

    // Closing stops the loop and waits for a pass in progress (see background-loop.test.ts).
    await app.close();
});
