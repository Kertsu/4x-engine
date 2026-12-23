import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, expect, it, vi } from "vitest";

import { createAccount, type TestAccount } from "./accounts.js";
import { fixturePack } from "./content-packs.js";
import { createApp } from "./test-app.js";
import { startPostgres } from "./test-database.js";

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const ADMIN = { authorization: "Bearer admin", "x-admin-actor": "Ops Alice" };
const NOW = new Date("2026-03-01T00:00:00Z");
const SOON = "2026-03-02T00:00:00.000Z";
const ID = "3f0f3b0e-6a53-4c55-9d0c-0f6a3a1d8a11";

let postgres: Awaited<ReturnType<typeof startPostgres>>;
let app: FastifyInstance;
let player: TestAccount;
let baseId: string;
let windowId: string;

beforeAll(async () => {
    postgres = await startPostgres();
    app = await createApp({
        databaseUrl: await postgres.createDatabase(),
        authSecret: "test",
        contentPackDir: fixturePack,
        adminToken: "admin",
        clock: { now: () => NOW },
    });
    player = await createAccount(app);
    baseId = await idOfCreated("/bases", player.headers, {});
    await idOfCreated(`/bases/${baseId}/alliance`, player.headers, { name: "Readers" });
    windowId = await idOfCreated("/admin/event-windows", ADMIN, {
        templateId: "gather-sprint",
        startsAt: SOON,
    });
}, 120_000);

afterAll(async () => {
    await app?.close();
    await postgres?.stop();
});

async function idOfCreated(
    url: string,
    headers: Record<string, string>,
    payload: Record<string, unknown>
): Promise<string> {
    const response = await app.inject({ method: "POST", url, headers, payload });
    expect(response.statusCode, response.body).toBe(201);

    return response.json<{ id: string }>().id;
}

/** Every list whose cursor holds a time: its path, and the cursor with that time. */
const LISTS: Array<{ list: string; path: () => string; cursor: (time: string) => string }> = [
    {
        list: "announcements",
        path: () => `/bases/${baseId}/alliance/announcements?`,
        cursor: (time) => `${time}/${ID}`,
    },
    {
        list: "alliance rewards",
        path: () => `/bases/${baseId}/alliance/rewards?`,
        cursor: (time) => `${time}/${ID}`,
    },
    {
        list: "invites",
        path: () => `/bases/${baseId}/alliance/invites?`,
        cursor: (time) => `${time}/${ID}`,
    },
    {
        list: "sent invites",
        path: () => `/bases/${baseId}/alliance/sent-invites?`,
        cursor: (time) => `${time}/${ID}`,
    },
    {
        list: "prizes",
        path: () => `/bases/${baseId}/prizes?`,
        cursor: (time) => `${time}/${ID}`,
    },
    {
        list: "transfers",
        path: () => `/bases/${baseId}/transfers?`,
        cursor: (time) => `${time}/${ID}`,
    },
    ...["personal", "alliance", "world"].map((scope) => ({
        list: `${scope} leaderboard`,
        path: () => `/events/${windowId}/leaderboard?scope=${scope}&`,
        cursor: (time: string) => `5/${time}/${ID}`,
    })),
];

it.each(LISTS)("$list: takes a cursor's time, and refuses a malformed one", async (list) => {
    const read = async (time: string) => {
        const response = await app.inject({
            url: `${list.path()}after=${encodeURIComponent(list.cursor(time))}`,
            headers: player.headers,
        });
        const { error } = response.json<{ error?: string }>();

        return [time, response.statusCode, error];
    };

    for (const time of [
        "2026-01-01T00:00:00.000Z",
        "2026-01-01T00:00:00Z",
        "0001-01-01T00:00:00.000Z",
        "9999-12-31T23:59:59.999Z",
    ]) {
        expect(await read(time)).toEqual([time, 200, undefined]);
    }
    for (const time of [
        "0000-01-01T00:00:00Z",
        "0000-12-31T23:59:59.999Z",
        "-000001-01-01T00:00:00.000Z",
        "+010000-01-01T00:00:00.000Z",
        "99999999999999",
        "2026-06-30T23:59:60Z",
        "2026-01-01T00:00:00+02:00",
    ]) {
        expect(await read(time)).toEqual([time, 400, "BAD_REQUEST"]);
    }
});

/** Every time an operator sends that is saved in a column of its own. */
const BODIES: Array<{ field: string; url: () => string; body: (time: string) => object }> = [
    {
        field: "a window's startsAt",
        url: () => "/admin/event-windows",
        body: (startsAt) => ({ templateId: "gather-sprint", startsAt }),
    },
    {
        field: "a window's endsAt",
        url: () => "/admin/event-windows",
        body: (endsAt) => ({ templateId: "gather-sprint", startsAt: SOON, endsAt }),
    },
    {
        field: "a schedule's anchorAt",
        url: () => "/admin/event-schedules",
        body: (anchorAt) => ({
            templateId: "gather-sprint",
            anchorAt,
            periodSeconds: 86_400,
            slots: [{ offsetSeconds: 0 }],
        }),
    },
    {
        field: "a schedule's untilAt",
        url: () => "/admin/event-schedules",
        body: (untilAt) => ({
            templateId: "gather-sprint",
            anchorAt: SOON,
            untilAt,
            periodSeconds: 86_400,
            slots: [{ offsetSeconds: 0 }],
        }),
    },
    {
        field: "a ban's until",
        url: () => `/admin/accounts/${player.accountId}/ban`,
        body: (until) => ({ until, reasonCode: "test" }),
    },
];

it.each(BODIES)("$field: refuses a time that Postgres can't take", async ({ url, body }) => {
    // The offset moves the second one into the year 10000.
    for (const time of ["0000-01-01T00:00:00Z", "9999-12-31T23:59:59-14:00"]) {
        const response = await app.inject({
            method: "POST",
            url: url(),
            headers: ADMIN,
            payload: body(time),
        });

        expect([time, response.statusCode, response.json<{ error: string }>().error]).toEqual([
            time,
            400,
            "BAD_REQUEST",
        ]);
    }
});
