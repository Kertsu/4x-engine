import { randomUUID } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { join as joinPath } from "node:path";

import {
    ArrivalGuard,
    CATCH_UP_LIMIT,
    CatchUpNeeded,
    createServices,
    DomainEventBus,
    mayLeavePlaces,
} from "@4x-engine/application";
import {
    addMilliseconds,
    addSeconds,
    endOf,
    MAX_CLOCK_DIFFERENCE_MS,
    recordFact,
    SETTLE_PATIENCE_SECONDS,
    type ChatRepository,
    type Clock,
    type Work,
} from "@4x-engine/core";
import { PgUnitOfWork, type DatabaseLimits } from "@4x-engine/persistence";
import type { FastifyInstance } from "fastify";
import { describe, expect, it, onTestFinished, vi } from "vitest";

import { cryptoRandom, loadContentPack } from "../src/app.js";
import { FakeReceiptProvider } from "../src/receipt/fake-receipt-provider.js";
import { createAccount } from "./accounts.js";
import { foundPlayer } from "./alliance-players.js";
import { BUNDLE_ID, createChain, signData, transactionOf } from "./app-store-stub.js";
import {
    add,
    after,
    insertBases,
    arrivalDatabase,
    pack,
    PATIENT,
    listed,
    settledAt,
    slowDown,
    speedUp,
    startWorker,
    testReports,
    transaction,
    waitingIds,
} from "./arrival-fixture.js";
import { addArrival, holdings, testArrival, testKind, type TestKind } from "./arrival-kinds.js";
import { copyFixturePack, fixturePack, unbootedPack } from "./content-packs.js";
import { expectRowLockWaiters } from "./postgres-locks.js";
import { createApp, TEST_AUTH } from "./test-app.js";

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const state = arrivalDatabase();

/** A server with no arrivals worker, so that only requests process arrivals. */
async function server(
    kind: TestKind,
    options: { clock?: Clock; poolSize?: number; limits?: Partial<DatabaseLimits> } = {}
) {
    const app = await createApp({
        databaseUrl: state.databaseUrl,
        authSecret: "test",
        contentPackDir: fixturePack,
        clock: options.clock ?? state.clock,
        adminToken: "admin",
        databasePoolSize: options.poolSize,
        databaseLimits: options.limits,
        arrivalKinds: [kind],
    });
    onTestFinished(() => app.close());

    return app;
}

/** A player's new base on `app`, and how to read it. */
async function player(app: FastifyInstance) {
    const { headers } = await createAccount(app, `player ${randomUUID().slice(0, 8)}`);
    const founded = await app.inject({ method: "POST", url: "/bases", headers });
    expect(founded.statusCode).toBe(201);
    const id: string = founded.json().id;

    return {
        id,
        headers,
        read: (on = app) => on.inject({ url: `/bases/${id}`, headers }),
        build: (key = randomUUID()) =>
            app.inject({
                method: "POST",
                url: `/bases/${id}/builds`,
                headers: { ...headers, "idempotency-key": key },
                payload: { buildingId: "storehouse" },
            }),
    };
}

async function buildJobs(baseId: string): Promise<number> {
    const { rows } = await state.database.execute<{ count: number }>(
        `select count(*)::int as count from queue_jobs where base_id = '${baseId}'`
    );
    return rows[0].count;
}

describe("a request", () => {
    it("catches its base up first, in order and dated each arrival's time, with no worker", async () => {
        const kind = testKind();
        const app = await server(kind);
        const { id, read } = await player(app);
        const other = await player(app);
        const { now } = state;
        const third = await add(state, { dueAt: addMilliseconds(now, -1), baseIds: [id] });
        // At the same instant, the stage decides.
        const scout = await add(state, {
            stage: "scout",
            dueAt: addMilliseconds(now, -2),
            baseIds: [id],
        });
        const first = await add(state, { dueAt: addMilliseconds(now, -2), baseIds: [id] });
        // Exactly now counts as passed: it comes before the request.
        const atNow = await add(state, { dueAt: now, baseIds: [id] });
        const later = await add(state, { dueAt: addMilliseconds(now, 1), baseIds: [id] });
        const unrelated = await add(state, {
            dueAt: addMilliseconds(now, -3),
            baseIds: [other.id],
        });

        const answer = await read();

        expect(answer.statusCode).toBe(200);
        expect(kind.applied).toEqual([first, scout, third, atNow]);
        expect((await testReports(state)).map(({ arrivalId, at }) => [arrivalId, at])).toEqual([
            [first, addMilliseconds(now, -2)],
            [scout, addMilliseconds(now, -2)],
            [third, addMilliseconds(now, -1)],
            [atNow, now],
        ]);
        expect(await waitingIds(state)).toEqual([later, unrelated].toSorted());
    });

    it("goes on with an arrival that the one before it added", async () => {
        let chained: string | null = null;
        const kind = testKind({
            afterApply: async ({ arrival, repositories }) => {
                if (!chained) {
                    chained = await addArrival(
                        repositories,
                        testArrival({
                            dueAt: addSeconds(arrival.dueAt, 1),
                            baseIds: arrival.baseIds,
                        })
                    );
                }
            },
        });
        const app = await server(kind);
        const { id, read } = await player(app);
        const first = await add(state, { dueAt: addSeconds(state.now, -10), baseIds: [id] });

        expect((await read()).statusCode).toBe(200);

        expect(kind.applied).toEqual([first, chained]);
        expect(await waitingIds(state)).toEqual([]);
    });

    it(`processes at most ${CATCH_UP_LIMIT} arrivals, then answers ARRIVAL_PENDING, and the next one goes on`, async () => {
        const kind = testKind();
        const app = await server(kind);
        const { id, read } = await player(app);
        for (let index = 0; index < CATCH_UP_LIMIT + 10; index++) {
            await add(state, { dueAt: addMilliseconds(state.now, -100 + index), baseIds: [id] });
        }

        const pending = await read();

        expect(pending.statusCode).toBe(503);
        expect(pending.json()).toMatchObject({ error: "ARRIVAL_PENDING" });
        expect(pending.headers["retry-after"]).toBe("1");
        expect(kind.applied).toHaveLength(CATCH_UP_LIMIT);
        expect((await read()).statusCode).toBe(200);
        expect(kind.applied).toHaveLength(CATCH_UP_LIMIT + 10);
    });

    it("sent twice with one key around ARRIVAL_PENDING carries out its action once", async () => {
        const kind = testKind();
        const app = await server(kind);
        const { id, build } = await player(app);
        for (let index = 0; index < CATCH_UP_LIMIT + 10; index++) {
            await add(state, { dueAt: addMilliseconds(state.now, -100 + index), baseIds: [id] });
        }
        const key = randomUUID();

        const pending = await build(key);
        expect(pending.json()).toMatchObject({ error: "ARRIVAL_PENDING" });
        expect(await buildJobs(id)).toBe(0);

        const built = await build(key);
        expect(built.statusCode).toBe(201);
        const repeated = await build(key);
        expect(repeated.statusCode).toBe(201);
        expect(repeated.json().buildQueue).toEqual(built.json().buildQueue);
        expect(await buildJobs(id)).toBe(1);
        expect(kind.applied).toHaveLength(CATCH_UP_LIMIT + 10);
    });

    it("catches up an arrival that became due between reading its base and saving it", async () => {
        const due = { at: null as Date | null, pass: false };
        const kind = testKind({
            // Asked when the base is loaded, under its lock: time passes the arrival right then.
            involvedAt: async () => {
                if (due.pass && due.at) {
                    due.pass = false;
                    state.now = addMilliseconds(due.at, 1_000);
                }
                return {};
            },
        });
        const app = await server(kind);
        const { id, build } = await player(app);
        due.at = addSeconds(state.now, 1);
        const arrival = await add(state, { dueAt: due.at, baseIds: [id] });
        due.pass = true;

        expect((await build()).statusCode).toBe(201);

        expect(kind.applied).toEqual([arrival]);
        expect(await waitingIds(state)).toEqual([]);
        expect(await settledAt(state, id)).toEqual(state.now);
        expect(await buildJobs(id)).toBe(1);
    });

    it("leaves an arrival that ran past its time limit to the worker, and answers at once from then on", async () => {
        const kind = testKind();
        // Below the second a slow report takes.
        const app = await server(kind, { limits: { queryMs: 300 } });
        const { id, read } = await player(app);
        const savedAt = await settledAt(state, id);
        const slow = await add(state, { dueAt: addSeconds(state.now, -1), baseIds: [id] });
        await slowDown(state, [slow]);
        // Each try gets as far as its report, which takes too long: no try counts it (#256).
        const tries = () => kind.applied.length;

        // The first request tries it once, and waits for the limit.
        const first = await read();
        expect(first.json()).toMatchObject({ error: "ARRIVAL_PENDING" });
        expect(first.headers["retry-after"]).toBe("1");
        expect(tries()).toBe(1);
        expect(await listed(state, slow)).toMatchObject({
            tries: 0,
            lastError: "SERVER_BUSY: query_limit",
        });
        // Later ones, also past its next try, don't try it again: the worker does.
        for (const seconds of [0, 10, 60]) {
            state.now = addSeconds(state.now, seconds);
            const pending = await read();
            expect(pending.json()).toMatchObject({ error: "ARRIVAL_PENDING" });
            expect(tries()).toBe(1);
        }
        expect(await settledAt(state, id)).toEqual(savedAt);

        await speedUp(state);
        expect((await startWorker(state, [kind]).processDue()).applied).toBe(1);
        expect((await read()).statusCode).toBe(200);
    });

    it("is told to try again in 30 seconds at most, also when its arrival rests for longer", async () => {
        const broken = new Set<string>();
        const kind = testKind({
            beforeApply: ({ arrival }) => {
                if (broken.has(arrival.id)) {
                    throw new Error("broken");
                }
            },
        });
        const app = await server(kind);
        const { id, read } = await player(app);
        const worker = startWorker(state, [kind]);
        // Other players' bases, founded as theirs is, so no two share a place on the map.
        for (let other = 0; other < 5; other++) {
            const { id: baseId } = await player(app);
            broken.add(await add(state, { dueAt: state.now, baseIds: [baseId] }));
        }
        const mine = await add(state, { dueAt: state.now, baseIds: [id] });
        broken.add(mine);
        // Ten minutes of a pass every 5 seconds: its kind is paused, and they rest.
        for (let step = 0; step < 120; step++) {
            expect((await worker.processDue()).ended).toEqual([]);
            state.now = addSeconds(state.now, 5);
        }
        // Until its next try is minutes away.
        const restLeft = async () =>
            (await listed(state, mine))!.retryAt!.getTime() - state.now.getTime();
        for (let tries = 0; tries < 60 && (await restLeft()) <= 60_000; tries++) {
            // A second on at least: slow tries of the others may have used up their share of time.
            state.now = addSeconds(state.now, Math.max(1, (await restLeft()) / 1_000));
            await worker.processDue();
        }
        expect(await restLeft()).toBeGreaterThan(60_000);

        const pending = await read();

        expect(pending.json()).toMatchObject({ error: "ARRIVAL_PENDING" });
        expect(pending.headers["retry-after"]).toBe("30");
    });

    it("gets ARRIVAL_PENDING for an arrival of a kind its server doesn't know, and its base isn't saved past it", async () => {
        const app = await server(testKind());
        const { id, build } = await player(app);
        const savedAt = await settledAt(state, id);
        await add(state, { kind: "newer", dueAt: addSeconds(state.now, -1), baseIds: [id] });

        const pending = await build();

        expect(pending.json()).toMatchObject({ error: "ARRIVAL_PENDING" });
        expect(pending.headers["retry-after"]).toBe("5");
        expect(await settledAt(state, id)).toEqual(savedAt);
        expect(await buildJobs(id)).toBe(0);
    });
});

it("refuses to save a base past an arrival involving it that is still on the list", async () => {
    const kind = testKind();
    const app = await server(kind);
    const { id } = await player(app);
    const savedAt = await settledAt(state, id);
    const arrival = await add(state, { dueAt: addSeconds(state.now, 1), baseIds: [id] });
    const unitOfWork = new PgUnitOfWork(state.database, PATIENT);

    const saving = unitOfWork.run(async (repositories) => {
        const guard = new ArrivalGuard(
            [kind],
            repositories,
            () => endOf(state.now),
            (base) => endOf(base.resourcesAt)
        );
        const { bases } = guard.guard(repositories);
        const base = (await bases.findByIdForUpdate(id))!;
        // As a path that forgot to catch up, past the arrival's time.
        await bases.update({ ...base, resourcesAt: addSeconds(state.now, 2) });
    });

    await expect(saving).rejects.toMatchObject({ name: "CatchUpNeeded", first: { id: arrival } });
    expect(await settledAt(state, id)).toEqual(savedAt);
});

it("doesn't take a base as it was before an arrival that is applied while it is read", async () => {
    const kind = testKind();
    const [id] = await insertBases(state, 1);
    const arrival = await add(state, { dueAt: state.now, baseIds: [id] });
    const worker = startWorker(state, [kind]);

    const reading = transaction(state, (repositories) => {
        const { bases } = repositories;
        const read = async (baseId: string) => {
            const base = await bases.findById(baseId);
            // Applied, saved and off the list by the time the read is done.
            await worker.processDue();
            return base;
        };
        const slow = Object.assign(Object.create(bases), { findById: read });
        const guard = new ArrivalGuard([kind], repositories, () => endOf(state.now));
        return guard.guard({ ...repositories, bases: slow }).bases.findById(id);
    });

    await expect(reading).rejects.toMatchObject({ name: "CatchUpNeeded", first: { id: arrival } });
});

it.each(["lockByIds", "findByIdForUpdate"] as const)(
    "asks again after %s for a base that it read before it had the lock",
    async (lock) => {
        const kind = testKind();
        const [id] = await insertBases(state, 1);

        const saving = transaction(state, async (repositories) => {
            const { bases } = new ArrivalGuard(
                [kind],
                repositories,
                () => endOf(state.now),
                (base) => endOf(base.resourcesAt)
            ).guard(repositories);
            const base = (await bases.findById(id))!;
            // Another action adds it, and it comes due while this one waits for the lock.
            await add(state, { dueAt: addSeconds(state.now, 1), baseIds: [id] });
            state.now = addSeconds(state.now, 2);
            await (lock === "lockByIds" ? bases.lockByIds([id]) : bases.findByIdForUpdate(id));
            await bases.update({ ...base, resourcesAt: state.now });
        });

        await expect(saving).rejects.toMatchObject({ name: "CatchUpNeeded" });
    }
);

it("answers ARRIVAL_PENDING, not a server error, for work that forgot to catch up", async () => {
    const app = await server(testKind());
    const arrival = testArrival({ dueAt: after(0), baseIds: [randomUUID()] });
    app.get("/forgot-to-catch-up", () => {
        throw new CatchUpNeeded(arrival.baseIds[0], endOf(state.now), {
            ...arrival,
            rank: 50,
            baseIds: [...arrival.baseIds],
            failure: null,
        });
    });

    const answer = await app.inject({ url: "/forgot-to-catch-up" });

    expect(answer.statusCode).toBe(503);
    expect(answer.json()).toMatchObject({ error: "ARRIVAL_PENDING" });
    expect(answer.headers["retry-after"]).toBe("2");
});

describe("at once", () => {
    it("the worker and requests on two servers apply each arrival once", async () => {
        const entered = Promise.withResolvers<void>();
        const held = Promise.withResolvers<void>();
        let first = true;
        const kind = testKind({
            beforeApply: async () => {
                if (first) {
                    first = false;
                    entered.resolve();
                    await held.promise;
                }
            },
        });
        const [one, two] = [await server(kind), await server(kind)];
        const { id, read } = await player(one);
        const arrival = await add(state, { dueAt: addSeconds(state.now, -1), baseIds: [id] });

        // The worker holds the base while it applies the arrival.
        const applying = startWorker(state, [kind]).processDue();
        await entered.promise;
        const reads = [read(one), read(two)];
        await expectRowLockWaiters(state.database, "bases", 2);
        held.resolve();

        expect((await applying).applied).toBe(1);
        expect((await Promise.all(reads)).map(({ statusCode }) => statusCode)).toEqual([200, 200]);
        expect(kind.applied).toEqual([arrival]);
        expect(await testReports(state)).toHaveLength(1);
    });

    it("requests never wait for a second connection, in the smallest pool", async () => {
        const inProgress = { count: 0, all: Promise.withResolvers<void>() };
        const poolSize = 3;
        const kind = testKind({
            // The first ones wait until a catch-up holds every connection of the pool.
            beforeApply: async () => {
                inProgress.count += 1;
                if (inProgress.count === poolSize) {
                    inProgress.all.resolve();
                }
                if (inProgress.count <= poolSize) {
                    await inProgress.all.promise;
                }
            },
        });
        const app = await server(kind, { poolSize });
        const players = [];
        for (let index = 0; index < 12; index++) {
            const each = await player(app);
            for (let arrival = 0; arrival < 3; arrival++) {
                await add(state, {
                    dueAt: addSeconds(state.now, -10 + arrival),
                    baseIds: [each.id],
                });
            }
            players.push(each);
        }

        const answers = await Promise.all(players.map(({ read }) => read()));

        expect(answers.map(({ statusCode }) => statusCode)).toEqual(players.map(() => 200));
        expect(kind.applied).toHaveLength(36);
    });
});

it("grants a store receipt only after the arrivals of its base, and once, however often it is sent", async () => {
    const kind = testKind();
    const chain = createChain();
    const directory = await copyFixturePack();
    await writeFile(
        joinPath(directory, "products.json"),
        JSON.stringify([{ id: "starter.pack", reward: { resources: { alpha: 10 } } }])
    );
    const app = await createApp({
        databaseUrl: state.databaseUrl,
        authSecret: "test",
        contentPackDir: directory,
        clock: state.clock,
        arrivalKinds: [kind],
        appStore: { bundleId: BUNDLE_ID, sandbox: false, testRoot: chain.root.certificate },
    });
    onTestFinished(() => app.close());
    const { id, accountId, headers } = await foundPlayer(app);
    const savedAt = await settledAt(state, id);
    state.now = addSeconds(state.now, 10);
    const dueAt = addSeconds(state.now, -2);
    // No server knows its kind: nothing can catch the base up.
    const unknown = await add(state, { kind: "newer", dueAt, baseIds: [id] });
    const signedTransaction = signData(chain, transactionOf(accountId));
    const submit = () =>
        app.inject({
            method: "POST",
            url: `/bases/${id}/receipts`,
            headers,
            payload: { provider: "app-store", receipt: { signedTransaction } },
        });
    const grants = async () => {
        const { rows } = await state.database.execute("select from receipts");
        return rows.length;
    };

    const pending = await submit();
    expect(pending.statusCode).toBe(503);
    expect(pending.json()).toMatchObject({ error: "ARRIVAL_PENDING" });
    expect(await grants()).toBe(0);
    expect(await settledAt(state, id)).toEqual(savedAt);

    await state.database.execute(`update arrivals set kind = 'test' where id = '${unknown}'`);
    expect((await submit()).statusCode).toBe(200);
    expect((await submit()).statusCode).toBe(200);
    expect(await grants()).toBe(1);
    expect(kind.applied).toEqual([unknown]);
    expect(await testReports(state)).toEqual([{ arrivalId: unknown, baseId: id, at: dueAt }]);
    expect(await settledAt(state, id)).toEqual(state.now);
});

it("lets a base be invited, join, be seen and leave while an arrival of it waits, and saves nothing of it", async () => {
    const app = await server(testKind());
    const [leader, member, joiner] = [
        await foundPlayer(app),
        await foundPlayer(app),
        await foundPlayer(app),
    ];
    const founded = await leader.post("", { name: "Waiting" });
    expect(founded.statusCode, founded.body).toBe(201);
    const { id: allianceId } = founded.json<{ id: string }>();
    const saved = async () =>
        (
            await state.database.execute(
                `select id, version, resources_at from bases
                    where id in ('${member.id}', '${joiner.id}') order by id`
            )
        ).rows;
    const before = await saved();
    const dueAt = addSeconds(state.now, -1);
    const waiting: Array<string> = [];
    for (const { id, headers } of [member, joiner]) {
        waiting.push(await add(state, { kind: "newer", dueAt, baseIds: [id] }));
        const read = await app.inject({ url: `/bases/${id}`, headers });
        expect(read.json()).toMatchObject({ error: "ARRIVAL_PENDING" });
    }

    // They lock the base or read a few of its columns: none loads it (see docs/arrivals.md).
    const steps = [
        () => leader.post("/sent-invites", { baseId: member.id }),
        () => leader.get("/sent-invites"),
        () => leader.post("/sent-invites/revoke", { baseId: member.id }),
        () => leader.post("/sent-invites", { baseId: member.id }),
        () => member.get("/invites"),
        () => member.post("/invites/decline", { allianceId }),
        () => leader.post("/sent-invites", { baseId: member.id }),
        () => member.post("/invites/accept", { allianceId }),
        () => member.post("/leave"),
        () => leader.send("PATCH", "/join-settings", { joinPolicy: "open" }),
        () => joiner.post("/join", { allianceId }),
        () => leader.post("/kick", { baseId: joiner.id }),
        () => app.inject({ url: `/bases/${member.id}/alliances`, headers: member.headers }),
        () => app.inject({ url: `/bases/${member.id}/profile`, headers: member.headers }),
    ];
    for (const [index, step] of steps.entries()) {
        const answer = await step();
        expect(answer.statusCode, `step ${index}: ${answer.body}`).toBeLessThan(300);
    }

    expect(await saved()).toEqual(before);
    expect(await waitingIds(state)).toEqual(waiting.toSorted());
});

it("posts in a chat that settles its base only after the arrivals of it, and in the others at once", async () => {
    const kind = testKind();
    const directory = await copyFixturePack();
    const requires = { levels: [{ buildingId: "storehouse", level: 1 }] };
    await writeFile(
        joinPath(directory, "chat.json"),
        JSON.stringify({ world: { requires }, direct: {} })
    );
    const app = await createApp({
        databaseUrl: state.databaseUrl,
        authSecret: "test",
        contentPackDir: directory,
        clock: state.clock,
        arrivalKinds: [kind],
    });
    onTestFinished(() => app.close());
    const [poster, other] = [await foundPlayer(app), await foundPlayer(app)];
    await state.database.execute(
        `update bases set buildings = '{"storehouse": [1]}' where id = '${poster.id}'`
    );
    state.now = addSeconds(state.now, 10);
    const dueAt = addSeconds(state.now, -1);
    const waiting = await add(state, { kind: "newer", dueAt, baseIds: [poster.id] });
    const key = randomUUID();
    const post = (channel: string, headers = {}) =>
        app.inject({
            method: "POST",
            url: `/bases/${poster.id}/chat/${channel}/messages`,
            headers: { ...poster.headers, ...headers },
            payload: { text: "Hello" },
        });
    const channels = async () =>
        (await state.database.execute<{ kind: string }>("select kind from chat_channels")).rows;

    const pending = await post("world", { "idempotency-key": key });
    expect(pending.json()).toMatchObject({ error: "ARRIVAL_PENDING" });
    expect(await channels()).toEqual([]);
    const direct = await post(`direct/${other.id}`);
    expect(direct.statusCode, direct.body).toBe(201);
    const threads = await app.inject({
        url: `/bases/${poster.id}/chat/direct`,
        headers: poster.headers,
    });
    expect(threads.statusCode, threads.body).toBe(200);
    expect(await waitingIds(state)).toEqual([waiting]);

    await state.database.execute(`update arrivals set kind = 'test' where id = '${waiting}'`);
    for (let sent = 0; sent < 2; sent++) {
        const answer = await post("world", { "idempotency-key": key });
        expect(answer.statusCode, answer.body).toBe(201);
        expect(answer.json()).toMatchObject({ seq: 1 });
    }
    expect(kind.applied).toEqual([waiting]);
    // The arrival saved the base at its own time; the post saves nothing of it.
    expect(await settledAt(state, poster.id)).toEqual(dueAt);
});

describe("clocks", () => {
    it("a server whose clock is ahead catches up early, and one behind waits without failing", async () => {
        const kind = testKind();
        const ahead = { now: () => addSeconds(state.now, 2) };
        const behind = { now: () => addSeconds(state.now, -2) };
        const [early, late] = [
            await server(kind, { clock: ahead }),
            await server(kind, { clock: behind }),
        ];
        const { id, read } = await player(early);
        const arrival = await add(state, { dueAt: addSeconds(state.now, 1), baseIds: [id] });

        expect((await read(late)).statusCode).toBe(200);
        expect(kind.applied).toEqual([]);
        expect((await read(early)).statusCode).toBe(200);
        expect(kind.applied).toEqual([arrival]);
        // Its result is dated its time, whoever applied it.
        expect(await testReports(state)).toMatchObject([{ at: addSeconds(state.now, 1) }]);
        expect((await read(late)).statusCode).toBe(200);
    });
});

/** Points of the fact the test kind scores in an event window. */
const BETA_POINTS = 10;

async function windowEndingSoon(app: FastifyInstance) {
    const window = await app.inject({
        method: "POST",
        url: "/admin/event-windows",
        headers: { authorization: "Bearer admin", "x-admin-actor": "operator" },
        payload: { templateId: "gather-sprint", startsAt: state.now.toISOString() },
    });
    expect(window.statusCode).toBe(201);
    return window.json<{ id: string; endsAt: string }>();
}

function freezer(kind: TestKind) {
    return createServices({
        pack,
        packIdentity: unbootedPack,
        clock: state.clock,
        random: cryptoRandom,
        unitOfWork: new PgUnitOfWork(state.database, PATIENT),
        domainEvents: new DomainEventBus(() => {}),
        auth: TEST_AUTH,
        arrivals: { kinds: [kind] },
    }).freezer;
}

async function personalRanking(windowId: string) {
    const { rows } = await state.database.execute<{ id: string; points: number }>(`
        select id, points::int as points from event_rankings where window_id = '${windowId}' and scope = 'personal'
    `);
    return rows;
}

describe("an event window", () => {
    it("is frozen with the points of an arrival before its end that nobody applied", async () => {
        const kind = testKind({
            // As gathering lands, worth 10 points in the window.
            changeBase: (base, { arrival }) =>
                recordFact(pack, base, {
                    kind: "resource.gathered",
                    occurredAt: arrival.dueAt,
                    attributes: { resourceId: "beta", amount: BETA_POINTS * 10, nodeLevel: 0 },
                    allianceId: null,
                    worldId: base.homeWorldId,
                }),
        });
        const app = await server(kind);
        const { id } = await player(app);
        const window = await windowEndingSoon(app);
        const endsAt = new Date(window.endsAt);
        await add(state, { dueAt: addSeconds(endsAt, -1), baseIds: [id] });

        state.now = addSeconds(endsAt, 3600);
        const pass = await freezer(kind).freezeDue();

        expect(pass.frozenWindows).toBe(1);
        expect(await personalRanking(window.id)).toEqual([{ id, points: BETA_POINTS }]);
    });

    it("waits for an arrival it can't apply, then freezes without its base after the patience", async () => {
        const kind = testKind();
        const app = await server(kind);
        const { id } = await player(app);
        const window = await windowEndingSoon(app);
        const endsAt = new Date(window.endsAt);
        await add(state, { kind: "newer", dueAt: addSeconds(endsAt, -1), baseIds: [id] });
        const freezing = freezer(kind);

        state.now = addSeconds(endsAt, 3600);
        const waiting = await freezing.freezeDue();
        expect(waiting).toMatchObject({ frozenWindows: 0, waitingWindows: 1 });
        expect(waiting.newFailures).toMatchObject([{ windowId: window.id, baseId: id }]);

        state.now = addSeconds(state.now, SETTLE_PATIENCE_SECONDS);
        const frozen = await freezing.freezeDue();
        expect(frozen.frozenWindows).toBe(1);
        expect(frozen.skippedBases).toEqual([{ windowId: window.id, baseIds: [id] }]);
    });
});

describe("background work", () => {
    const PRODUCT = "starter.pack";

    /** A server that sells PRODUCT, and an event that scores what is bought. */
    async function shop(fakeReceipts: FakeReceiptProvider, kind: TestKind = testKind()) {
        const directory = await copyFixturePack();
        await writeFile(
            joinPath(directory, "products.json"),
            JSON.stringify([{ id: PRODUCT, reward: { resources: { alpha: 10 } } }])
        );
        const events = JSON.parse(await readFile(joinPath(directory, "events.json"), "utf8"));
        await writeFile(
            joinPath(directory, "events.json"),
            JSON.stringify([
                ...events,
                {
                    id: "receipt-event",
                    durationSeconds: 60,
                    rules: [{ on: "receipt.granted", points: 1 }],
                    tiers: [{ points: 1, reward: { resources: { alpha: 1 } } }],
                },
            ])
        );
        const app = await createApp(
            {
                databaseUrl: state.databaseUrl,
                authSecret: "test",
                contentPackDir: directory,
                clock: state.clock,
                maintenanceToken: "maintenance",
                adminToken: "admin",
                receiptsFake: true,
                arrivalKinds: [kind],
            },
            fakeReceipts
        );
        onTestFinished(() => app.close());
        // Its background work, as a loop of the server runs it.
        const background = createServices({
            pack: loadContentPack(directory),
            packIdentity: unbootedPack,
            clock: state.clock,
            random: cryptoRandom,
            unitOfWork: new PgUnitOfWork(state.database, PATIENT),
            domainEvents: new DomainEventBus(() => {}),
            auth: TEST_AUTH,
            receiptProviders: new Map([["fake", fakeReceipts]]),
            arrivals: { kinds: [kind] },
        });
        return Object.assign(app, { freezer: background.freezer });
    }

    it("leaves a base whose arrival can't be processed out of maintenance and refunds, and refunds it once later", async () => {
        const fakeReceipts = new FakeReceiptProvider();
        const app = await shop(fakeReceipts);
        const [held, free] = [await player(app), await player(app)];
        for (const { id, headers } of [held, free]) {
            const bought = await app.inject({
                method: "POST",
                url: `/bases/${id}/receipts`,
                headers,
                payload: { provider: "fake", receipt: { transactionId: id, productId: PRODUCT } },
            });
            expect(bought.statusCode).toBe(200);
            fakeReceipts.void(id, state.now);
        }
        // No server knows its kind: no request on the base can catch it up.
        await add(state, { kind: "newer", dueAt: addSeconds(state.now, -1), baseIds: [held.id] });
        // And a march without a result that arrived two days ago, which maintenance settles.
        const [world] = (await state.database.execute<{ id: string }>("select id from worlds"))
            .rows;
        const twoDaysAgo = addSeconds(state.now, -2 * 24 * 3600).toISOString();
        const tomorrow = addSeconds(state.now, 24 * 3600).toISOString();
        await state.database.execute(`
            insert into marches (id, base_id, world_id, target_x, target_y, army, started_at,
                    arrives_at, returns_at, returned)
                values ('${randomUUID()}', '${held.id}', '${world.id}', 0, 0, '{}',
                    '${twoDaysAgo}', '${twoDaysAgo}', '${tomorrow}', false)
        `);
        const maintain = async () => {
            const answer = await app.inject({
                method: "POST",
                url: "/maintenance/prune",
                headers: { authorization: "Bearer maintenance" },
            });
            expect(answer.statusCode, answer.body).toBe(200);
            return answer.json<{ refundedReceipts: number; pendingBases: Array<string> }>();
        };

        expect(await maintain()).toMatchObject({ refundedReceipts: 1, pendingBases: [held.id] });
        // Polled again, the one refunded already doesn't count twice.
        expect(await maintain()).toMatchObject({ refundedReceipts: 0, pendingBases: [held.id] });

        await state.database.execute("delete from arrivals");
        expect(await maintain()).toMatchObject({ refundedReceipts: 1, pendingBases: [] });
        expect(await maintain()).toMatchObject({ refundedReceipts: 0, pendingBases: [] });
        const { rows } = await state.database.execute<{ status: string }>(
            "select status from receipts order by base_id"
        );
        expect(rows.map(({ status }) => status)).toEqual(["voided", "voided"]);
    });

    /**
     * A window that scores receipts, with a purchase in it that the store has refunded since. The
     * base has an arrival after the window's end that fails until `mend`, so only the refund waits
     * for it, not the window's own settle.
     */
    async function heldRefund(store: FakeReceiptProvider) {
        let broken = true;
        const kind = testKind({
            beforeApply: () => {
                if (broken) {
                    throw new Error("broken");
                }
            },
        });
        const app = await shop(store, kind);
        const window = await app.inject({
            method: "POST",
            url: "/admin/event-windows",
            headers: { authorization: "Bearer admin", "x-admin-actor": "operator" },
            payload: { templateId: "receipt-event", startsAt: state.now.toISOString() },
        });
        expect(window.statusCode).toBe(201);
        const { id: windowId, endsAt } = window.json<{ id: string; endsAt: string }>();
        const held = await player(app);
        state.now = addSeconds(state.now, 1);
        const bought = await app.inject({
            method: "POST",
            url: `/bases/${held.id}/receipts`,
            headers: held.headers,
            payload: { provider: "fake", receipt: { transactionId: "t", productId: PRODUCT } },
        });
        expect(bought.statusCode).toBe(200);
        store.void("t", state.now);
        const arrivalId = await add(state, {
            dueAt: addSeconds(new Date(endsAt), 1),
            baseIds: [held.id],
        });
        // Well past its end.
        state.now = addSeconds(new Date(endsAt), 3600);

        return { app, kind, windowId, endsAt, held, arrivalId, mend: () => (broken = false) };
    }

    it("freezes a window that scores receipts only once a refund left for later is in, however long that takes, and says why it waits", async () => {
        const { app, kind, windowId, held, arrivalId, mend } = await heldRefund(
            new FakeReceiptProvider()
        );
        const maintain = async () =>
            (
                await app.inject({
                    method: "POST",
                    url: "/maintenance/prune",
                    headers: { authorization: "Bearer maintenance" },
                })
            ).json<{ frozenWindows: number; waitingWindows: number; refundedReceipts: number }>();

        // It waits for the refund, which waits for the arrival, also far past the patience for a
        // base that fails to settle, on the loop and in maintenance.
        for (let step = 0; step < 4; step++) {
            state.now = addSeconds(state.now, SETTLE_PATIENCE_SECONDS);
            expect(await app.freezer.freezeDue()).toMatchObject({
                frozenWindows: 0,
                waitingWindows: 1,
                newFailures: [],
                refundWaits: [{ windowId, baseId: held.id, error: { arrivalId } }],
                skippedBases: [],
            });
            expect(await maintain()).toMatchObject({ frozenWindows: 0, waitingWindows: 1 });
        }
        // A season with the window can't close meanwhile, and says what it waits for.
        const admin = async (url: string, payload: object) =>
            app.inject({
                method: "POST",
                url,
                headers: { authorization: "Bearer admin", "x-admin-actor": "operator" },
                payload,
            });
        const [{ id: firstWorld }] = (
            await state.database.execute<{ id: string }>("select id from worlds")
        ).rows;
        const secondWorld = (await admin("/admin/worlds", {})).json<{ id: string }>().id;
        // Two more windows, not due yet: they count as they stand.
        const laterIds: Array<string> = [];
        for (const days of [1, 2]) {
            const later = await admin("/admin/event-windows", {
                templateId: "receipt-event",
                startsAt: addSeconds(state.now, days * 24 * 3600).toISOString(),
            });
            laterIds.push(later.json<{ id: string }>().id);
        }
        const match = await admin("/admin/matches", {
            formatId: "weekly",
            worldIds: [firstWorld, secondWorld],
            windowIds: [windowId, ...laterIds],
        });
        expect(match.statusCode, match.body).toBe(201);
        const season = await admin("/admin/seasons", {
            tiers: [[firstWorld, secondWorld]],
            promote: 0,
            demote: 0,
            matchIds: [match.json<{ id: string }>().id],
            phases: [],
        });
        expect(season.statusCode, season.body).toBe(201);
        const close = () => admin(`/admin/seasons/${season.json<{ id: string }>().id}/close`, {});
        const refused = await close();
        expect(refused.statusCode, refused.body).toBe(409);
        expect(refused.json<{ message: string }>().message).toContain(
            `event window ${windowId} waits for a refund of base ${held.id}, which waits for ` +
                `arrival ${arrivalId}`
        );

        // Once its kind works, the worker applies it: the refund comes, then the freeze, without
        // the refunded points.
        mend();
        expect((await startWorker(state, [kind]).processDue()).applied).toBe(1);
        expect(await maintain()).toMatchObject({ refundedReceipts: 1, frozenWindows: 1 });
        const { rows } = await state.database.execute<{ points: number }>(
            `select points::int as points from event_rankings where window_id = '${windowId}'`
        );
        expect(rows.every(({ points }) => points === 0)).toBe(true);
        expect((await close()).statusCode).toBe(200);
    });

    it("holds a window back for a refund that another server left for later while this one read it", async () => {
        const store = new FakeReceiptProvider();
        const { app, endsAt, held } = await heldRefund(store);
        // The window is due, and the refund so new that a cursor at it counts as just now.
        state.now = addSeconds(new Date(endsAt), 120);
        const listVoided = store.listVoided.bind(store);
        const asked = Promise.withResolvers<void>();
        const answer = Promise.withResolvers<void>();
        vi.spyOn(store, "listVoided").mockImplementationOnce(async (since) => {
            const voids = await listVoided(since);
            asked.resolve();
            await answer.promise;
            return voids;
        });

        const slow = app.freezer.freezeDue();
        await asked.promise;
        const other = await app.inject({
            method: "POST",
            url: "/maintenance/prune",
            headers: { authorization: "Bearer maintenance" },
        });
        answer.resolve();

        expect(other.json()).toMatchObject({ pendingBases: [held.id], frozenWindows: 0 });
        expect(await slow).toMatchObject({ frozenWindows: 0, waitingWindows: 1 });
    });

    it("freezes a window without waiting for a refund of the store's test environment", async () => {
        class TestEnvironment extends FakeReceiptProvider {
            override async listVoided() {
                return [];
            }

            listSandboxVoided(since: Date | null) {
                return super.listVoided(since);
            }
        }
        const { app, windowId, held } = await heldRefund(new TestEnvironment());

        const maintained = await app.inject({
            method: "POST",
            url: "/maintenance/prune",
            headers: { authorization: "Bearer maintenance" },
        });

        expect(maintained.json()).toMatchObject({
            refundedReceipts: 0,
            failedRefundPolls: [],
            pendingBases: [held.id],
            frozenWindows: 1,
            waitingWindows: 0,
        });
        const { rows } = await state.database.execute(
            `select 1 from event_results where window_id = '${windowId}'`
        );
        expect(rows).toHaveLength(1);
    });
});

describe("work outside a player's action", () => {
    it("carries out an account's deletion only after the arrivals of its bases, and leaves it for the next pass while one can't be processed", async () => {
        const kind = testKind();
        const app = await createApp({
            databaseUrl: state.databaseUrl,
            authSecret: "test",
            contentPackDir: fixturePack,
            clock: state.clock,
            maintenanceToken: "maintenance",
            accountDeletionGraceDays: 0,
            arrivalKinds: [kind],
        });
        onTestFinished(() => app.close());
        const { id, headers } = await player(app);
        const savedAt = await settledAt(state, id);
        const asked = await app.inject({ method: "POST", url: "/accounts/me/deletion", headers });
        expect(asked.statusCode, asked.body).toBe(201);
        // Due by every server's clock.
        state.now = addMilliseconds(state.now, MAX_CLOCK_DIFFERENCE_MS + 10_000);
        // No server knows its kind: nothing can catch the base up.
        const dueAt = addSeconds(state.now, -2);
        const unknown = await add(state, { kind: "newer", dueAt, baseIds: [id] });
        const maintain = async () => {
            const answer = await app.inject({
                method: "POST",
                url: "/maintenance/prune",
                headers: { authorization: "Bearer maintenance" },
            });
            expect(answer.statusCode, answer.body).toBe(200);
            return answer.json<{
                deletedAccounts: number;
                failedAccountDeletions: number;
                pendingBases: Array<string>;
            }>();
        };

        expect(await maintain()).toMatchObject({
            deletedAccounts: 0,
            failedAccountDeletions: 1,
            pendingBases: [id],
        });
        expect(await settledAt(state, id)).toEqual(savedAt);

        // Its kind is known again, as another of its arrivals.
        await state.database.execute(`update arrivals set kind = 'test' where id = '${unknown}'`);
        state.now = addSeconds(state.now, 1);
        expect(await maintain()).toMatchObject({
            deletedAccounts: 1,
            failedAccountDeletions: 0,
            pendingBases: [],
        });
        expect(kind.applied).toEqual([unknown]);
        expect(await testReports(state)).toEqual([{ arrivalId: unknown, baseId: id, at: dueAt }]);
        expect(await settledAt(state, id)).toEqual(state.now);
    });

    it("carries out an account's deletion in one go though an arrival of its second base falls due while the first one's messages are renamed", async () => {
        const kind = testKind();
        const app = await createApp({
            databaseUrl: state.databaseUrl,
            authSecret: "test",
            contentPackDir: fixturePack,
            clock: state.clock,
            adminToken: "admin",
            accountDeletionGraceDays: 0,
            arrivalKinds: [kind],
        });
        onTestFinished(() => app.close());
        const { headers } = await player(app);
        const opened = await app.inject({
            method: "POST",
            url: "/admin/worlds",
            headers: { authorization: "Bearer admin", "x-admin-actor": "operator" },
        });
        const second = await app.inject({
            method: "POST",
            url: "/bases",
            headers,
            payload: { worldId: opened.json<{ id: string }>().id },
        });
        expect(second.statusCode, second.body).toBe(201);
        const asked = await app.inject({ method: "POST", url: "/accounts/me/deletion", headers });
        expect(asked.statusCode, asked.body).toBe(201);
        state.now = addMilliseconds(state.now, MAX_CLOCK_DIFFERENCE_MS + 10_000);
        const startedAt = state.now;
        const secondId = second.json<{ id: string }>().id;
        const arrival = await add(state, { dueAt: addSeconds(startedAt, 5), baseIds: [secondId] });
        const renamed: Array<string> = [];
        // A base that wrote much in chat: its messages take ten seconds to rename.
        class SlowRenames extends PgUnitOfWork {
            override runLong<T>(work: Work<T>): Promise<T> {
                return super.runLong((repositories) => {
                    const chat: ChatRepository = Object.create(repositories.chat);
                    chat.renameAuthor = async (baseId, name) => {
                        renamed.push(baseId);
                        state.now = addSeconds(state.now, 10);
                        await repositories.chat.renameAuthor(baseId, name);
                    };
                    return work({ ...repositories, chat });
                });
            }
        }
        const { accountDeletions } = createServices({
            pack,
            packIdentity: unbootedPack,
            clock: state.clock,
            random: cryptoRandom,
            unitOfWork: new SlowRenames(state.database, PATIENT),
            domainEvents: new DomainEventBus(() => {}),
            auth: TEST_AUTH,
            arrivals: { kinds: [kind] },
        });

        expect(await accountDeletions.deleteDue()).toMatchObject({
            deletedAccounts: 1,
            failedAccountDeletions: 0,
        });

        expect(renamed).toHaveLength(2);
        // Both were saved as of the start, before the arrival, which stays for the worker.
        expect(await settledAt(state, secondId)).toEqual(startedAt);
        expect(await waitingIds(state)).toEqual([arrival]);
    });

    it("resets a base's name by an operator only after the arrivals of the base, and saves nothing while one can't be processed", async () => {
        const kind = testKind();
        const app = await server(kind);
        const { id } = await player(app);
        const services = createServices({
            pack,
            packIdentity: unbootedPack,
            clock: state.clock,
            random: cryptoRandom,
            unitOfWork: new PgUnitOfWork(state.database, PATIENT),
            domainEvents: new DomainEventBus(() => {}),
            auth: TEST_AUTH,
            arrivals: { kinds: [kind] },
        });
        const savedAt = await settledAt(state, id);
        state.now = addSeconds(state.now, 10);
        const dueAt = addSeconds(state.now, -2);
        const unknown = await add(state, { kind: "newer", dueAt, baseIds: [id] });

        await expect(services.profiles.resetProfile(id)).rejects.toMatchObject({
            code: "ARRIVAL_PENDING",
            baseId: id,
        });
        expect(await settledAt(state, id)).toEqual(savedAt);

        await state.database.execute(`update arrivals set kind = 'test' where id = '${unknown}'`);
        const reset = await services.profiles.resetProfile(id);

        expect(reset.baseId).toBe(id);
        expect(kind.applied).toEqual([unknown]);
        expect(await testReports(state)).toEqual([{ arrivalId: unknown, baseId: id, at: dueAt }]);
        expect(await settledAt(state, id)).toEqual(state.now);
    });
});

it("lets a base leave a place only once nothing due there waits", async () => {
    const [listedId, holderId] = await insertBases(state, 2);
    const node = { worldId: randomUUID(), pointId: "node:n" };
    const held = holdings();
    held.hold(holderId, node);
    const kind = testKind(held.kind);
    await add(state, { dueAt: addSeconds(state.now, -1), baseIds: [listedId], point: node });
    const leave = () =>
        transaction(state, async (repositories) => {
            await repositories.bases.lockByIds([holderId]);
            return mayLeavePlaces(repositories, { baseIds: [], points: [node] }, state.now);
        });

    expect(await leave()).toBe(false);
    expect((await startWorker(state, [kind]).processDue()).applied).toBe(1);
    expect(await leave()).toBe(true);
});
