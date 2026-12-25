import { randomUUID } from "node:crypto";

import { addMilliseconds, MS_PER_DAY } from "@4x-engine/core";
import { schema } from "@4x-engine/persistence";
import type { FastifyInstance } from "fastify";
import { beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";

import { routesOf } from "./api-routes.js";
import { add, after, arrivalDatabase, insertBases } from "./arrival-fixture.js";
import { testKind, type TestKindOptions } from "./arrival-kinds.js";
import { fixturePack } from "./content-packs.js";
import { createApp } from "./test-app.js";
import { expectSessions } from "./test-database.js";

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const ADMIN = { authorization: "Bearer admin", "x-admin-actor": "Alice" };

const HOUR_MS = 60 * 60 * 1000;

/** No account, arrival, window or anything else has it. */
const NOBODY = "00000000-0000-4000-8000-00000000dead";

const state = arrivalDatabase();

let app: FastifyInstance;

beforeEach(async () => {
    app = await startApp();
});

async function startApp(kindOptions: TestKindOptions = {}): Promise<FastifyInstance> {
    const started = await createApp({
        databaseUrl: state.databaseUrl,
        authSecret: "test",
        contentPackDir: fixturePack,
        clock: state.clock,
        adminToken: "admin",
        maintenanceToken: "maintenance",
        arrivalKinds: [testKind(kindOptions)],
    });
    onTestFinished(() => started.close());

    return started;
}

type AdminCall = { method: "POST" | "PUT" | "DELETE"; url: string; payload?: object };

const send = (call: AdminCall, headers: Record<string, string> = ADMIN, on = app) =>
    on.inject({ ...call, headers });

/** Sends a call that must succeed, and returns its answer. */
async function succeed(call: AdminCall) {
    const answer = await send(call);
    expect(answer.statusCode, answer.body).toBeLessThan(300);

    return answer.body === "" ? null : answer.json();
}

const rows = () => state.database.select().from(schema.adminAudit);

/** The rows that `work` leaves in the log. */
async function rowsOf(work: () => Promise<unknown>) {
    const known = new Set((await rows()).map(({ id }) => id));
    await work();

    return (await rows()).filter(({ id }) => !known.has(id));
}

const iso = (ms: number) => addMilliseconds(state.now, ms).toISOString();

const openWorld = async (): Promise<string> =>
    (await succeed({ method: "POST", url: "/admin/worlds" })).id;

const accountId = async (): Promise<string> =>
    (await app.inject({ method: "POST", url: "/accounts" })).json().accountId;

const windowRequest = (startsInMs = HOUR_MS) => ({
    templateId: "gather-sprint",
    startsAt: iso(startsInMs),
    endsAt: iso(startsInMs + HOUR_MS),
});

const createWindow = async (startsInMs?: number): Promise<string> =>
    (
        await succeed({
            method: "POST",
            url: "/admin/event-windows",
            payload: windowRequest(startsInMs),
        })
    ).id;

const scheduleRequest = () => ({
    templateId: "gather-sprint",
    anchorAt: iso(HOUR_MS),
    periodSeconds: 86_400,
    slots: [{ offsetSeconds: 0, options: ["gather-sprint", "gather-race"], cutoffSeconds: 60 }],
});

const createSchedule = async (): Promise<string> =>
    (await succeed({ method: "POST", url: "/admin/event-schedules", payload: scheduleRequest() }))
        .id;

async function matchRequest() {
    return {
        formatId: "weekly",
        worldIds: [await openWorld(), await openWorld()],
        windowIds: [await createWindow(), await createWindow(), await createWindow()],
    };
}

/** What creates a season of two tiers with one match, whose worlds swap places at its close. */
async function seasonRequest() {
    const match = await matchRequest();
    const { id } = await succeed({ method: "POST", url: "/admin/matches", payload: match });

    return {
        tiers: match.worldIds.map((worldId) => [worldId]),
        promote: 1,
        demote: 0,
        matchIds: [id],
        phases: [{ name: "ranked", startsAt: iso(0), endsAt: iso(MS_PER_DAY), ranked: true }],
    };
}

async function createSeason() {
    const payload = await seasonRequest();
    const { id } = await succeed({ method: "POST", url: "/admin/seasons", payload });

    return { id: String(id), tiers: payload.tiers };
}

const post = (url: string, payload: object): AdminCall => ({ method: "POST", url, payload });

const ban = (id: string, payload: object = { reasonCode: "spam" }): AdminCall => ({
    method: "POST",
    url: `/admin/accounts/${id}/ban`,
    payload,
});

const lift = (id: string): AdminCall => ({ method: "DELETE", url: `/admin/accounts/${id}/ban` });

const deletion = (id: string): AdminCall => ({
    method: "POST",
    url: `/admin/accounts/${id}/deletion`,
});

const stop = (id: string): AdminCall => ({
    method: "POST",
    url: `/admin/event-schedules/${id}/stop`,
});

const deleteWindow = (id: string): AdminCall => ({
    method: "DELETE",
    url: `/admin/event-windows/${id}`,
});

const deleteSchedule = (id: string): AdminCall => ({
    method: "DELETE",
    url: `/admin/event-schedules/${id}`,
});

const choose = (id: string, templateId: string): AdminCall => ({
    method: "PUT",
    url: `/admin/event-schedules/${id}/slots/0/choice`,
    payload: { templateId },
});

const cancel = (id: string): AdminCall => ({ method: "POST", url: `/admin/arrivals/${id}/cancel` });

const close = (id: string): AdminCall => ({ method: "POST", url: `/admin/seasons/${id}/close` });

/** A valid call of a route, and the row it writes. Without `targetId`, the answer's `id`. */
type Write = {
    call: AdminCall;
    action: string;
    targetType: string;
    targetId?: string;
    details: object;
};

/**
 * Every admin route that changes something, with a valid call that does. A new one belongs here:
 * the test below fails for a route that isn't.
 */
const WRITES: Record<string, () => Promise<Write>> = {
    "POST /admin/accounts/:accountId/ban": async () => {
        const id = await accountId();
        const until = iso(HOUR_MS);
        return {
            call: ban(id, { until, reasonCode: "spam", note: "the player's name is Bob" }),
            action: "account.ban",
            targetType: "account",
            targetId: id,
            details: {
                before: null,
                after: { banId: expect.any(String), until, reasonCode: "spam" },
            },
        };
    },
    "DELETE /admin/accounts/:accountId/ban": async () => {
        const id = await accountId();
        const given = await succeed(ban(id));
        return {
            call: lift(id),
            action: "account.lift",
            targetType: "account",
            targetId: id,
            details: {
                before: { banId: given.id, until: null, reasonCode: "spam" },
                after: null,
            },
        };
    },
    "POST /admin/accounts/:accountId/deletion": async () => {
        const id = await accountId();
        return {
            call: deletion(id),
            action: "account.deletion.schedule",
            targetType: "account",
            targetId: id,
            details: { deletesAt: iso(14 * MS_PER_DAY) },
        };
    },
    "POST /admin/arrivals/:arrivalId/cancel": async () => {
        const [baseId] = await insertBases(state, 1);
        const dueAt = after(1);
        const id = await add(state, { dueAt, baseIds: [baseId] });
        return {
            call: cancel(id),
            action: "arrival.cancel",
            targetType: "arrival",
            targetId: id,
            details: {
                kind: "test",
                dueAt: dueAt.toISOString(),
                baseIds: [baseId],
                point: null,
                tries: 0,
            },
        };
    },
    "POST /admin/event-windows": async () => ({
        call: { method: "POST", url: "/admin/event-windows", payload: windowRequest() },
        action: "event.window.create",
        targetType: "event-window",
        details: { ...windowRequest(), worldIds: null },
    }),
    "DELETE /admin/event-windows/:windowId": async () => {
        const id = await createWindow();
        return {
            call: deleteWindow(id),
            action: "event.window.delete",
            targetType: "event-window",
            targetId: id,
            details: { before: { ...windowRequest(), worldIds: null } },
        };
    },
    "POST /admin/event-schedules": async () => ({
        call: { method: "POST", url: "/admin/event-schedules", payload: scheduleRequest() },
        action: "event.schedule.create",
        targetType: "event-schedule",
        details: { ...scheduleRequest(), untilAt: null, worldIds: null },
    }),
    "POST /admin/event-schedules/:scheduleId/stop": async () => {
        const id = await createSchedule();
        return {
            call: stop(id),
            action: "event.schedule.stop",
            targetType: "event-schedule",
            targetId: id,
            details: { before: { untilAt: null }, after: { untilAt: iso(0) } },
        };
    },
    "PUT /admin/event-schedules/:scheduleId/slots/:offsetSeconds/choice": async () => {
        const id = await createSchedule();
        return {
            call: choose(id, "gather-race"),
            action: "event.schedule.choose",
            targetType: "event-schedule",
            targetId: id,
            details: {
                offsetSeconds: 0,
                before: { templateId: null },
                after: { templateId: "gather-race" },
            },
        };
    },
    "DELETE /admin/event-schedules/:scheduleId": async () => {
        const id = await createSchedule();
        return {
            call: deleteSchedule(id),
            action: "event.schedule.delete",
            targetType: "event-schedule",
            targetId: id,
            details: { before: { ...scheduleRequest(), untilAt: null, worldIds: null } },
        };
    },
    "POST /admin/worlds": async () => ({
        call: { method: "POST", url: "/admin/worlds", payload: { name: "Second" } },
        action: "world.open",
        targetType: "world",
        details: { number: 2, name: "Second" },
    }),
    "POST /admin/matches": async () => {
        const payload = await matchRequest();
        return {
            call: { method: "POST", url: "/admin/matches", payload },
            action: "match.create",
            targetType: "match",
            details: payload,
        };
    },
    "POST /admin/seasons": async () => {
        const payload = await seasonRequest();
        return {
            call: { method: "POST", url: "/admin/seasons", payload },
            action: "season.create",
            targetType: "season",
            details: payload,
        };
    },
    "POST /admin/seasons/:seasonId/close": async () => {
        const { id, tiers } = await createSeason();
        // Past the end of its windows, which the close has to freeze first.
        state.now = addMilliseconds(state.now, 3 * HOUR_MS);
        const [[top], [bottom]] = tiers;
        return {
            call: close(id),
            action: "season.close",
            targetType: "season",
            targetId: id,
            details: {
                standings: [
                    [{ worldId: top, victoryPoints: 0 }],
                    [{ worldId: bottom, victoryPoints: 0 }],
                ],
                before: { tiers },
                after: { tiers: [[top, bottom], []] },
            },
        };
    },
};

it("knows every admin route that changes something", async () => {
    const changing = (await routesOf(app)).filter((route) =>
        /^(?!GET |HEAD )\w+ \/admin\//.test(route)
    );

    expect(changing.toSorted()).toEqual(Object.keys(WRITES).toSorted());
});

describe.each(Object.entries(WRITES))("%s", (_route, prepare) => {
    it("writes exactly one row, with who did what", async () => {
        const { call, ...expected } = await prepare();

        const created: { id?: string } = {};
        const written = await rowsOf(async () => {
            Object.assign(created, await succeed(call));
        });

        expect(written).toEqual([
            {
                id: expect.any(String),
                at: state.now,
                actor: "Alice",
                targetId: created.id,
                ...expected,
            },
        ]);
    });

    it("leaves no row and no change when its work fails after the row was written", async () => {
        const { call } = await prepare();
        // It fails in the commit, once everything else is done.
        await state.database.execute(`
            create function refuse_audit() returns trigger language plpgsql as
                $$ begin raise exception 'told to fail'; end $$;
            create constraint trigger refuse_audit after insert on admin_audit
                deferrable initially deferred for each row execute function refuse_audit();
        `);
        const failed = await rowsOf(async () => {
            expect((await send(call)).statusCode).toBe(500);
        });
        await state.database.execute("drop function refuse_audit cascade");
        expect(failed).toEqual([]);

        // Nothing had changed, so the same call does all of it now.
        expect(await rowsOf(() => succeed(call))).toHaveLength(1);
    });

    it("writes no row for a caller without the token or a name", async () => {
        const { call } = await prepare();

        const written = await rowsOf(async () => {
            expect((await send(call, { "x-admin-actor": "Alice" })).statusCode).toBe(401);
            expect((await send(call, { authorization: "Bearer admin" })).statusCode).toBe(400);
        });

        expect(written).toEqual([]);
    });
});

it("writes no row for a refused call", async () => {
    const id = await accountId();
    const [baseId] = await insertBases(state, 1);
    const early = await add(state, { dueAt: after(HOUR_MS), baseIds: [baseId] });
    const window = await createWindow(0);
    const schedule = await createSchedule();
    const { id: season } = await createSeason();
    await succeed(close(season));
    const refusals: Array<[number, string, AdminCall]> = [
        [400, "BAD_REQUEST", ban(id, { reasonCode: "Not A Code" })],
        [400, "BAN_ENDS_IN_PAST", ban(id, { reasonCode: "spam", until: iso(-1) })],
        [400, "BAD_REQUEST", lift("not-a-uuid")],
        [404, "NOT_FOUND", ban(NOBODY)],
        [404, "NOT_FOUND", lift(NOBODY)],
        [404, "NOT_FOUND", deletion(NOBODY)],
        [404, "ARRIVAL_NOT_FOUND", cancel(NOBODY)],
        [409, "ARRIVAL_NOT_DUE", cancel(early)],
        [
            400,
            "INVALID_EVENT_WINDOW",
            post("/admin/event-windows", { ...windowRequest(), startsAt: iso(-1) }),
        ],
        [
            404,
            "UNKNOWN_WORLD",
            post("/admin/event-windows", { ...windowRequest(), worldIds: [NOBODY] }),
        ],
        [404, "UNKNOWN_EVENT", deleteWindow(NOBODY)],
        [409, "EVENT_STARTED", deleteWindow(window)],
        [
            404,
            "UNKNOWN_WORLD",
            post("/admin/event-schedules", { ...scheduleRequest(), worldIds: [NOBODY] }),
        ],
        [404, "UNKNOWN_EVENT", stop(NOBODY)],
        [404, "UNKNOWN_EVENT", deleteSchedule(NOBODY)],
        [404, "UNKNOWN_EVENT", choose(NOBODY, "gather-race")],
        [400, "INVALID_EVENT_CHOICE", choose(schedule, "spend-drive")],
        [400, "BAD_REQUEST", post("/admin/worlds", { name: "" })],
        [
            404,
            "UNKNOWN_WORLD",
            post("/admin/matches", { ...(await matchRequest()), worldIds: [NOBODY, randomUUID()] }),
        ],
        [
            404,
            "UNKNOWN_MATCH",
            post("/admin/seasons", { ...(await seasonRequest()), matchIds: [NOBODY] }),
        ],
        [404, "UNKNOWN_SEASON", close(NOBODY)],
        [409, "SEASON_CLOSED", close(season)],
    ];

    for (const [status, error, call] of refusals) {
        const written = await rowsOf(async () => {
            const answer = await send(call);
            expect([answer.statusCode, answer.json().error]).toEqual([status, error]);
        });
        expect(written, error).toEqual([]);
    }

    state.now = addMilliseconds(state.now, 2 * HOUR_MS);
    const started = await rowsOf(async () => {
        expect((await send(deleteSchedule(schedule))).statusCode).toBe(409);
    });
    expect(started).toEqual([]);
});

it("writes no row for an arrival whose safe ending fails", async () => {
    app = await startApp({
        beforeEnd: () => {
            throw new Error("broken");
        },
    });
    const [baseId] = await insertBases(state, 1);
    const id = await add(state, { dueAt: after(1), baseIds: [baseId] });

    expect((await send(cancel(id))).json().error).toBe("ARRIVAL_END_FAILED");

    expect(await rows()).toEqual([]);
});

describe("a call that changes nothing writes no row", () => {
    it.each([
        ["the same ban again", ban, 200],
        ["a deletion asked for again", deletion, 200],
    ])("%s", async (_name, callFor, status) => {
        const id = await accountId();
        await succeed(callFor(id));

        const written = await rowsOf(async () => {
            expect((await send(callFor(id))).statusCode).toBe(status);
        });

        expect(written).toEqual([]);
    });

    it("a lift without a ban", async () => {
        const id = await accountId();

        expect(await rowsOf(() => succeed(lift(id)))).toEqual([]);
    });

    it("a stop of a schedule that has ended", async () => {
        const id = await createSchedule();
        const stopped = await succeed(stop(id));
        state.now = addMilliseconds(state.now, HOUR_MS);

        const written = await rowsOf(async () => expect(await succeed(stop(id))).toEqual(stopped));

        expect(written).toEqual([]);
    });
});

it("keeps what was there before each change of a ban or a choice", async () => {
    const id = await accountId();
    const first = await succeed(ban(id, { reasonCode: "spam", note: "secret" }));
    const [replaced] = await rowsOf(() => succeed(ban(id, { reasonCode: "cheating" })));
    expect(replaced.details).toEqual({
        before: { banId: first.id, until: null, reasonCode: "spam" },
        after: { banId: expect.any(String), until: null, reasonCode: "cheating" },
    });

    const schedule = await createSchedule();
    await succeed(choose(schedule, "gather-race"));
    state.now = addMilliseconds(state.now, 1);
    const [chosen] = await rowsOf(() => succeed(choose(schedule, "gather-sprint")));
    expect(chosen.details).toEqual({
        offsetSeconds: 0,
        before: { templateId: "gather-race" },
        after: { templateId: "gather-sprint" },
    });
});

/** Sends both while a lock on the row holds them, then lets go; returns their statuses. */
async function bothBehind(table: string, id: string, calls: [AdminCall, AdminCall]) {
    const sent = await state.database.transaction(async (transaction) => {
        await transaction.execute(`select 1 from ${table} where id = '${id}' for update`);
        const answers = calls.map((call) => send(call));
        await expectSessions(state.database, "wait_event_type = 'Lock'", 2);
        return { answers };
    });

    return (await Promise.all(sent.answers))
        .map(({ statusCode }) => statusCode)
        .toSorted((left, right) => left - right);
}

describe("two calls at once", () => {
    it("delete a window once, with one row", async () => {
        const id = await createWindow();

        const written = await rowsOf(async () =>
            expect(
                await bothBehind("event_windows", id, [deleteWindow(id), deleteWindow(id)])
            ).toEqual([204, 404])
        );

        expect(written).toHaveLength(1);
    });

    it("stop a schedule once, with one row", async () => {
        const id = await createSchedule();

        const written = await rowsOf(async () =>
            expect(await bothBehind("event_schedules", id, [stop(id), stop(id)])).toEqual([
                200, 200,
            ])
        );

        expect(written).toHaveLength(1);
    });

    it("choose for a slot one after the other, each with the choice before its own", async () => {
        const id = await createSchedule();
        const clock = vi.spyOn(state.clock, "now");
        onTestFinished(() => clock.mockRestore());
        let ticks = 0;
        clock.mockImplementation(() => addMilliseconds(state.now, ++ticks));

        const written = await rowsOf(async () =>
            expect(
                await bothBehind("event_schedules", id, [
                    choose(id, "gather-race"),
                    choose(id, "gather-race"),
                ])
            ).toEqual([200, 200])
        );

        expect(written.map(({ details }) => details.before)).toEqual(
            expect.arrayContaining([{ templateId: null }, { templateId: "gather-race" }])
        );
    });
});

it("records a season's close once, by the call that closes it after one that crashed", async () => {
    const { id } = await createSeason();
    state.now = addMilliseconds(state.now, 3 * HOUR_MS);
    // The first call freezes the windows, and fails where it would close the season.
    await state.database.execute(`
        create function refuse_close() returns trigger language plpgsql as
            $$ begin raise exception 'told to fail'; end $$;
        create trigger refuse_close before update on seasons
            for each row execute function refuse_close();
    `);
    const crashed = await rowsOf(async () => {
        expect((await send(close(id))).statusCode).toBe(500);
    });
    expect(crashed).toEqual([]);
    const frozen = await state.database.select().from(schema.eventResults);
    expect(frozen).toHaveLength(3);
    await state.database.execute("drop function refuse_close cascade");

    const written = await rowsOf(async () => {
        const again = await send(close(id), { ...ADMIN, "x-admin-actor": "Bob" });
        expect(again.statusCode).toBe(200);
        expect((await send(close(id))).statusCode).toBe(409);
    });

    expect(written).toMatchObject([{ actor: "Bob", action: "season.close", targetId: id }]);
});

it("keeps its rows through maintenance, also of a deleted account, without a ban's note", async () => {
    const id = await accountId();
    await succeed(ban(id, { reasonCode: "spam", note: "the player's name is Bob" }));
    await succeed(deletion(id));
    const kept = await rows();
    state.now = addMilliseconds(state.now, 400 * MS_PER_DAY);

    const pruned = await app.inject({
        method: "POST",
        url: "/maintenance/prune",
        headers: { authorization: "Bearer maintenance" },
    });

    expect(pruned.json()).toMatchObject({ deletedAccounts: 1 });
    expect(await rows()).toEqual(kept);
    expect(kept).toHaveLength(2);
    expect(JSON.stringify(kept)).not.toContain("Bob");
});

type Page = { entries: Array<{ id: string; at: string }>; next: string | null };

const listAudit = async (query: Record<string, string> = {}): Promise<Page> => {
    const answer = await app.inject({ url: "/admin/audit", query, headers: ADMIN });
    expect(answer.statusCode, answer.body).toBe(200);
    return answer.json();
};

const auditRow = (
    index: number,
    change: Partial<typeof schema.adminAudit.$inferInsert> = {}
): typeof schema.adminAudit.$inferInsert => ({
    id: `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`,
    at: after(0),
    actor: "Alice",
    action: "world.open",
    targetType: "world",
    targetId: NOBODY,
    details: { index },
    ...change,
});

describe("GET /admin/audit", () => {
    it("lists what operators changed, newest first, as it was recorded", async () => {
        const id = await openWorld();
        const world = (await rows())[0];
        state.now = addMilliseconds(state.now, 1);
        await succeed(ban(await accountId()));

        const { entries, next } = await listAudit();

        expect(entries).toMatchObject([{ action: "account.ban" }, { action: "world.open" }]);
        expect(entries[1]).toEqual({ ...world, targetId: id, at: world.at.toISOString() });
        expect(next).toBeNull();
        // Reading leaves no row of its own.
        expect(await rows()).toHaveLength(2);
    });

    it("finds an operator by a name outside ASCII, sent as UTF-8 or as Latin-1", async () => {
        for (const header of [Buffer.from("José").toString("latin1"), "José"]) {
            const { statusCode } = await send(post("/admin/worlds", {}), {
                ...ADMIN,
                "x-admin-actor": header,
            });
            expect(statusCode).toBe(201);
        }

        const { entries } = await listAudit({ actor: "José" });

        expect(entries).toMatchObject([{ actor: "José" }, { actor: "José" }]);
    });

    it("pages across many rows of the same moment without skipping or repeating one", async () => {
        const entries = Array.from({ length: 120 }, (_, index) =>
            // The first 10 are older and the last 10 newer; the 100 between share a moment.
            auditRow(index, { at: after(index < 10 ? index - 20 : index < 110 ? 0 : index) })
        );
        await state.database.insert(schema.adminAudit).values(entries);

        const sizes: Array<number> = [];
        const seen: Array<string> = [];
        let next: string | null = null;
        do {
            const page: Page = await listAudit(next ? { after: next } : {});
            sizes.push(page.entries.length);
            seen.push(...page.entries.map(({ id }) => id));
            next = page.next;
            // One made meanwhile comes before all of them, and moves none.
            const newer = auditRow(1_000 + sizes.length, { at: after(HOUR_MS) });
            await state.database.insert(schema.adminAudit).values(newer);
        } while (next);

        expect(sizes).toEqual([50, 50, 20]);
        expect(seen).toEqual(entries.map(({ id }) => id).toReversed());
    });

    it("has no next page when the last one is full", async () => {
        const entries = Array.from({ length: 50 }, (_, index) => auditRow(index));
        await state.database.insert(schema.adminAudit).values(entries);

        const page = await listAudit();

        expect([page.entries.length, page.next]).toEqual([50, null]);
    });

    it("filters by target type, target and actor, alone and together, on every page", async () => {
        const target = randomUUID();
        // Each of the 8 combinations of the three, 60 times over, all at one moment.
        const entries = Array.from({ length: 480 }, (_, index) =>
            auditRow(index, {
                targetType: index & 1 ? "season" : "match",
                targetId: index & 2 ? target : NOBODY,
                actor: index & 4 ? "Bob" : "Alice",
            })
        );
        await state.database.insert(schema.adminAudit).values(entries);

        for (const mask of [1, 2, 3, 4, 5, 6, 7]) {
            const filter = {
                ...(mask & 1 && { targetType: "season" }),
                // As an operator may paste it.
                ...(mask & 2 && { targetId: target.toUpperCase() }),
                ...(mask & 4 && { actor: " Bob " }),
            };
            const seen: Array<string> = [];
            let next: string | null = null;
            do {
                const page: Page = await listAudit({ ...filter, ...(next && { after: next }) });
                seen.push(...page.entries.map(({ id }) => id));
                next = page.next;
            } while (next);

            const matching = entries.filter((_, index) => (index & mask) === mask);
            expect(seen, JSON.stringify(filter)).toEqual(matching.map(({ id }) => id).toReversed());
        }
        expect((await listAudit({ actor: "bob" })).entries).toEqual([]);
    });

    it("refuses a target type it doesn't know and a cursor it didn't give", async () => {
        for (const query of [
            { targetType: "wolrd" },
            { targetId: "" },
            { actor: " " },
            { after: "" },
            { after: after(0).toISOString() },
            { after: `yesterday/${NOBODY}` },
            { after: `0000-01-01T00:00:00Z/${NOBODY}` },
            { after: `${after(0).toISOString()}/1` },
        ]) {
            const answer = await app.inject({ url: "/admin/audit", query, headers: ADMIN });
            expect(answer.statusCode, JSON.stringify(query)).toBe(400);
            expect(answer.json().error).toBe("BAD_REQUEST");
        }
    });
});
