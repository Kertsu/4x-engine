import { rm } from "node:fs/promises";

import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, expect, it, onTestFinished, vi } from "vitest";

import { createAccount, homeWorldOf, type TestAccount } from "./accounts.js";
import { createPack, fixturePack } from "./content-packs.js";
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
let worldId: string;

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
    worldId = await homeWorldOf(app, player);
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
const LISTS: Array<{
    list: string;
    path: () => string;
    cursor: (time: string) => string;
    headers?: Record<string, string>;
}> = [
    {
        list: "arrivals",
        path: () => "/admin/arrivals?",
        cursor: (time) => `${time}/50/${ID}`,
        headers: ADMIN,
    },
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
        path: () => `/events/${windowId}/leaderboard?scope=${scope}&worldId=${worldId}&`,
        cursor: (time: string) => `5/${time}/${ID}`,
    })),
];

it.each(LISTS)("$list: takes a cursor's time, and refuses a malformed one", async (list) => {
    const read = async (time: string) => {
        const response = await app.inject({
            url: `${list.path()}after=${encodeURIComponent(list.cursor(time))}`,
            headers: list.headers ?? player.headers,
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

const LAST_TIME = "9999-12-31T23:59:59.999Z";

it("takes a window that ends by the last time there is, and refuses a later one", async () => {
    for (const { times, answer } of [
        // The template ends it an hour after it starts.
        { times: { startsAt: "9999-12-31T23:30:00Z" }, answer: [400, "INVALID_EVENT_WINDOW"] },
        { times: { startsAt: SOON, endsAt: LAST_TIME }, answer: [201, undefined] },
    ]) {
        const response = await app.inject({
            method: "POST",
            url: "/admin/event-windows",
            headers: ADMIN,
            payload: { templateId: "gather-sprint", ...times },
        });

        expect([response.statusCode, response.json<{ error?: string }>().error]).toEqual(answer);
    }
});

const HOUR = 3600;
const DAY = 24 * HOUR;

/** An hour of buying snacks, with a prize for each of the first two. */
const SPRINT = {
    id: "sprint",
    durationSeconds: HOUR,
    rules: [{ on: "purchase.made", points: 1 }],
    rankRewards: { personal: [{ from: 1, to: 2, reward: { resources: { food: 3 } } }] },
};

type Player = { id: string; headers: { authorization: string } };
type Event = { eventId: string; endsAt: string; claimEndsAt: string; points: number };

/** A database in the last days of 9999, and servers on it with a clock that the test sets. */
async function lastDays() {
    const databaseUrl = await postgres.createDatabase();
    // Three days before the end: the sessions last that long, and end in time to be saved.
    const clock = { time: "9999-12-28T23:59:59Z" };
    const boot = async (template: object) => {
        const contentPackDir = await createPack({
            resources: [{ id: "food", defaultStorage: 1000, starting: 100 }],
            buildings: [],
            items: [{ id: "snack", effect: { type: "resources", amounts: { food: 1 } } }],
            store: [{ id: "snack", currency: "food", price: 1, reward: { items: { snack: 1 } } }],
            events: [template],
        });
        onTestFinished(() => rm(contentPackDir, { recursive: true, force: true }));
        const server = await createApp({
            databaseUrl,
            authSecret: "test",
            contentPackDir,
            adminToken: "admin",
            maintenanceToken: "maintenance",
            refreshTokenTtlDays: 3,
            clock: { now: () => new Date(clock.time) },
        });
        onTestFinished(() => server.close());
        const send = async <Answer>(
            method: "GET" | "POST",
            url: string,
            headers: Record<string, string>,
            payload?: object
        ): Promise<Answer> => {
            const response = await server.inject({ method, url, headers, payload });
            expect([200, 201], `${url}: ${response.body}`).toContain(response.statusCode);

            return response.json<Answer>();
        };

        return {
            schedule: (kind: "windows" | "schedules", body: object) =>
                send<{ id: string }>("POST", `/admin/event-${kind}`, ADMIN, body),
            found: async (): Promise<Player> => {
                const { headers } = await createAccount(server);

                return { headers, id: (await send<{ id: string }>("POST", "/bases", headers)).id };
            },
            /** Scores a point in every window that runs. */
            buy: ({ id, headers }: Player) =>
                send("POST", `/bases/${id}/store/snack/purchase`, headers),
            events: async ({ id, headers }: Player) =>
                (await send<{ events: Array<Event> }>("GET", `/bases/${id}/events`, headers))
                    .events,
            /** The points on the leaderboard of the player's world, best first. */
            points: async (eventId: string, { headers }: Player) =>
                (
                    await send<{ entries: Array<{ points: number }> }>(
                        "GET",
                        `/events/${eventId}/leaderboard?worldId=${await homeWorldOf(server, { headers })}`,
                        headers
                    )
                ).entries.map(({ points }) => points),
            prizes: async ({ id, headers }: Player) =>
                (
                    await send<{ prizes: Array<{ expiresAt: string }> }>(
                        "GET",
                        `/bases/${id}/prizes`,
                        headers
                    )
                ).prizes,
            frozen: async () =>
                (
                    await send<{ frozenWindows: number }>("POST", "/maintenance/prune", {
                        authorization: "Bearer maintenance",
                    })
                ).frozenWindows,
        };
    };

    return { clock, boot };
}

it("freezes a window whose claim period and prizes would end after the year 9999", async () => {
    const { clock, boot } = await lastDays();
    const server = await boot({ ...SPRINT, claimSeconds: 2 * DAY, prizeExpiresDays: 1 });
    const buyer = await server.found();
    const { id } = await server.schedule("windows", {
        templateId: "sprint",
        startsAt: "9999-12-30T23:00:00Z",
        endsAt: "9999-12-30T23:59:50Z",
    });

    clock.time = "9999-12-30T23:30:00Z";
    await server.buy(buyer);
    clock.time = "9999-12-31T01:00:00Z";

    expect(await server.frozen()).toBe(1);
    expect(await server.events(buyer)).toMatchObject([{ eventId: id, claimEndsAt: LAST_TIME }]);
    expect(await server.prizes(buyer)).toMatchObject([{ expiresAt: LAST_TIME }]);
});

it("keeps a running window when a new pack's times go past the year 9999", async () => {
    const { clock, boot } = await lastDays();
    const old = await boot(SPRINT);
    const [early, late] = [await old.found(), await old.found()];
    const schedule = await old.schedule("schedules", {
        templateId: "sprint",
        anchorAt: "9999-12-29T12:00:00Z",
        periodSeconds: DAY,
        slots: [{ offsetSeconds: 0 }],
    });
    const eventId = `${schedule.id}:9999-12-29T12:00:00.000Z`;
    clock.time = "9999-12-29T12:10:00Z";
    await old.buy(early);

    const patched = await boot({
        ...SPRINT,
        durationSeconds: 7 * DAY,
        claimSeconds: 7 * DAY,
        prizeExpiresDays: 3_000_000,
    });
    await patched.buy(late);
    await patched.buy(late);

    // It keeps the end that its points were saved with; tomorrow's goes by the new pack.
    const window = { eventId, endsAt: "9999-12-29T13:00:00.000Z" };
    const next = { endsAt: LAST_TIME, points: 0 };
    expect(await patched.events(early)).toMatchObject([{ ...window, points: 1 }, next]);
    expect(await patched.events(late)).toMatchObject([{ ...window, points: 2 }, next]);
    expect(await patched.points(eventId, late)).toEqual([2, 1]);
    clock.time = "9999-12-29T14:00:00Z";
    expect(await patched.frozen()).toBe(1);
});

it("ends a schedule's windows with the year 9999", async () => {
    const { clock, boot } = await lastDays();
    const server = await boot(SPRINT);
    const buyer = await server.found();
    const { id } = await server.schedule("schedules", {
        templateId: "sprint",
        anchorAt: "9999-12-31T23:30:00Z",
        periodSeconds: HOUR / 2,
        slots: [{ offsetSeconds: 0 }],
    });

    clock.time = "9999-12-31T23:40:00Z";
    await server.buy(buyer);

    // The next would start in the year 10000.
    expect(await server.events(buyer)).toMatchObject([
        { eventId: `${id}:9999-12-31T23:30:00.000Z`, endsAt: LAST_TIME, points: 1 },
    ]);
});
