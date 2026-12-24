import { fileURLToPath } from "node:url";

import { buildApi } from "@4x-engine/api";
import { createServices, DomainEventBus, type Services } from "@4x-engine/application";
import { addSeconds, type Repositories } from "@4x-engine/core";
import { PgUnitOfWork, type Connection } from "@4x-engine/persistence";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";

import { cryptoRandom, loadContentPack, type AppConfig } from "../src/app.js";
import { createAccount } from "./accounts.js";
import { untilTaken } from "./action-requests.js";
import { routesOf } from "./api-routes.js";
import { unbootedPack } from "./content-packs.js";
import { behindBaseLock, WAITS_FOR_KEY, waitsForAdvisoryLock } from "./postgres-locks.js";
import { spawnServer } from "./server-process.js";
import { createAppAsSent, TEST_AUTH, TEST_API } from "./test-app.js";
import {
    connectForTest,
    expectSessions,
    startPostgres,
    startProxy,
    terminateSessions,
    WAIT,
} from "./test-database.js";

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const contentPackDir = fileURLToPath(new URL("../../../content/fixture", import.meta.url));
const start = new Date("2026-01-01T00:00:00Z");
const DAY_SECONDS = 24 * 60 * 60;

/** Longer than a test, so that only a lock it lets go of ends a wait. */
const PATIENT = { lockMs: 50_000, transactionMs: 50_000, queryMs: 50_000 };

/** A session stopped by `pauseActions`. */
const PAUSED = waitsForAdvisoryLock("(classid, objid, objsubid) = (0, 1, 1)");

let postgres: Awaited<ReturnType<typeof startPostgres>>;
let databaseUrl: string;
let database: Connection["db"];
let unitOfWork: PgUnitOfWork;
let now: Date;

beforeAll(async () => {
    postgres = await startPostgres();
}, 120_000);

afterAll(() => postgres?.stop());

beforeEach(async () => {
    now = start;
    databaseUrl = await postgres.createDatabase();
    database = connectForTest(databaseUrl);
    unitOfWork = new PgUnitOfWork(database);
});

async function startApp(config: Partial<AppConfig> = {}): Promise<FastifyInstance> {
    const app = await createAppAsSent({
        databaseUrl,
        contentPackDir,
        authSecret: "test",
        adminToken: "admin",
        maintenanceToken: "maintenance",
        clock: { now: () => now },
        databaseLimits: PATIENT,
        ...config,
    });
    onTestFinished(() => app.close());

    return app;
}

const CHANGING_METHODS = ["POST", "PUT", "PATCH", "DELETE"] as const;

type Method = (typeof CHANGING_METHODS)[number];
type Headers = Record<string, string>;
type Request = { method?: Method; path: string; payload?: object | string };

/** Sends `request` with `key`. Text goes out as it is, and an object as JSON. */
const send = (
    app: FastifyInstance,
    headers: Headers,
    { method = "POST", path, payload }: Request,
    key: string = crypto.randomUUID()
) =>
    app.inject({
        method,
        url: path,
        headers: {
            ...headers,
            "idempotency-key": key,
            ...(payload === undefined ? {} : { "content-type": "application/json" }),
        },
        payload,
    });

type Answer = Awaited<ReturnType<typeof send>>;

const isRepeat = ({ headers }: Answer) => headers["idempotent-replayed"] === "true";

/** A player whose base can do each thing in ACTIONS right away. */
async function player(app: FastifyInstance) {
    const { accountId, headers } = await createAccount(app);
    const founded = await send(app, headers, { path: "/bases" });
    const id = String(founded.json().id);
    await unitOfWork.run(async ({ bases }) => {
        const base = (await bases.findByIdForUpdate(id))!;
        await bases.update({
            ...base,
            buildings: { ...base.buildings, storehouse: [1] },
            resources: { ...base.resources, alpha: 500, beta: 500 },
            items: { "crate-alpha": 2, "speedup-1m": 2 },
            units: { "unit-a": 3 },
        });
    });

    return {
        id,
        accountId,
        headers,
        read: async (path = "") =>
            (await app.inject({ method: "GET", url: `/bases/${id}${path}`, headers })).json(),
    };
}

type Player = Awaited<ReturnType<typeof player>>;

const training = ({ id }: { id: string }, count = 2): Request => ({
    path: `/bases/${id}/training`,
    payload: { unitId: "unit-a", count },
});
const crate = ({ id }: { id: string }): Request => ({ path: `/bases/${id}/items/crate-alpha/use` });
const purchase = ({ id }: { id: string }): Request => ({
    path: `/bases/${id}/store/crate-deal/purchase`,
});
const claim = ({ id }: { id: string }): Request => ({
    path: `/bases/${id}/quests/supply-check/claim`,
    payload: { step: 0 },
});

/** One of each kind of action. Founding is a new account's, and the rest a player's. */
const ACTIONS: Array<{
    name: string;
    request: (base: { id: string }) => Request;
    status: number;
    newAccount?: boolean;
}> = [
    { name: "a purchase", request: purchase, status: 200 },
    { name: "a training order", request: training, status: 201 },
    {
        name: "a march",
        request: ({ id }) => ({
            path: `/bases/${id}/marches`,
            payload: { spawnId: "spawn-1", army: { "unit-a": 3 } },
        }),
        status: 201,
    },
    { name: "an item use", request: crate, status: 200 },
    { name: "a claim", request: claim, status: 200 },
    { name: "founding a base", request: () => ({ path: "/bases" }), status: 201, newAccount: true },
    {
        name: "an alliance action",
        request: ({ id }) => ({ path: `/bases/${id}/alliance`, payload: { name: "Alliance" } }),
        status: 201,
    },
];

async function actionOf({ request, newAccount }: (typeof ACTIONS)[number], app: FastifyInstance) {
    const owner = newAccount ? { id: "", ...(await createAccount(app)) } : await player(app);

    return { headers: owner.headers, request: request(owner) };
}

/** Every row of every table, to see that nothing at all was written. */
async function everyRow(): Promise<Record<string, unknown>> {
    const tables = await database.execute<{ name: string }>(
        "select tablename as name from pg_tables where schemaname = 'public'"
    );
    const contents: Record<string, unknown> = {};
    for (const { name } of tables.rows) {
        // The row version too, so that a row saved again unchanged counts.
        const { rows } = await database.execute(
            `select ctid, xmin, t.* from "${name}" t order by t::text`
        );
        contents[name] = rows;
    }

    return contents;
}

const keyRows = async (key: string) =>
    (
        await database.execute<{ accountId: string; result: unknown }>(
            `select account_id as "accountId", result from action_keys where key = '${key}'`
        )
    ).rows;

/**
 * Stops each action right after it saved its key, until `resume`. `at` "commit" stops it in its
 * commit instead.
 */
async function pauseActions(at: "key" | "commit" = "key") {
    await database.execute(`
        create function pause() returns trigger language plpgsql as $$ begin
            perform pg_advisory_xact_lock_shared(1);
            return null;
        end $$;
        create constraint trigger pause after insert on action_keys
            ${at === "commit" ? "deferrable initially deferred" : ""}
            for each row execute function pause();
    `);
    const holder = await database.$client.connect();
    await holder.query("select pg_advisory_lock(1)");
    let paused = true;
    const resume = async () => {
        if (paused) {
            paused = false;
            await holder.query("select pg_advisory_unlock(1)");
            holder.release();
        }
    };
    onTestFinished(resume);

    return resume;
}

describe("an action sent again", () => {
    it.each(ACTIONS)("runs once: $name", async (action) => {
        const app = await startApp();
        const { headers, request } = await actionOf(action, app);
        const key = crypto.randomUUID();

        const first = await send(app, headers, request, key);
        expect(first.statusCode).toBe(action.status);
        expect(isRepeat(first)).toBe(false);
        const rows = await everyRow();
        const second = await send(app, headers, request, key);

        expect(second.statusCode).toBe(action.status);
        expect(isRepeat(second)).toBe(true);
        expect(second.json()).toEqual(first.json());
        expect(await everyRow()).toEqual(rows);
    });

    it.each(ACTIONS)("runs once when two servers get it at once: $name", async (action) => {
        const [app, other] = [await startApp(), await startApp()];
        const { headers, request } = await actionOf(action, app);
        const key = crypto.randomUUID();
        const resume = await pauseActions();

        const first = send(app, headers, request, key);
        await expectSessions(database, PAUSED, 1);
        const second = untilTaken(() => send(other, headers, request, key));
        await expectSessions(database, WAITS_FOR_KEY, 1);
        await resume();

        const answers = [await first, await second];
        expect(answers.map(({ statusCode }) => statusCode)).toEqual([action.status, action.status]);
        expect(answers.map(isRepeat)).toEqual([false, true]);
        expect(answers[1].json()).toEqual(answers[0].json());
    });

    it("gets the base as it is now", async () => {
        const app = await startApp();
        const owner = await player(app);
        const key = crypto.randomUUID();
        const first = await send(app, owner.headers, training(owner), key);
        now = addSeconds(now, 10);
        await send(app, owner.headers, crate(owner));

        const repeat = await send(app, owner.headers, training(owner), key);

        expect(isRepeat(repeat)).toBe(true);
        expect(repeat.statusCode).toBe(201);
        expect(repeat.json()).toEqual(await owner.read());
        expect(repeat.json().items).not.toEqual(first.json().items);
        expect(await keyRows(key)).toMatchObject([{ accountId: owner.accountId, result: null }]);
    });

    it("gets the base it founded as it is now", async () => {
        const app = await startApp();
        const { headers } = await createAccount(app);
        const key = crypto.randomUUID();
        const first = await send(app, headers, { path: "/bases" }, key);
        const { id } = first.json();
        await send(app, headers, {
            path: `/bases/${id}/builds`,
            payload: { buildingId: "storehouse" },
        });

        const repeat = await send(app, headers, { path: "/bases" }, key);

        expect(repeat.json()).toMatchObject({ id, buildQueue: [{ buildingId: "storehouse" }] });
        expect(await keyRows(key)).toMatchObject([{ result: { baseId: id } }]);
    });

    it("gets any other result as it was", async () => {
        const app = await startApp();
        const owner = await player(app);
        const key = crypto.randomUUID();
        const create = { path: `/bases/${owner.id}/alliance`, payload: { name: "Before" } };
        const first = await send(app, owner.headers, create, key);
        const renamed = await send(app, owner.headers, {
            method: "PUT",
            path: `/bases/${owner.id}/alliance/description`,
            payload: { description: "After" },
        });
        expect(renamed.json().description).toBe("After");

        const repeat = await send(app, owner.headers, create, key);

        expect(repeat.json()).toEqual(first.json());
        expect(repeat.statusCode).toBe(201);
    });

    it("is the same action with its fields in another order and other spaces", async () => {
        const app = await startApp();
        const owner = await player(app);
        const key = crypto.randomUUID();
        const { path } = training(owner);
        await send(app, owner.headers, { path, payload: `{"unitId":"unit-a","count":2}` }, key);

        const repeat = await send(
            app,
            owner.headers,
            { path, payload: `{ "count": 2,\n "unitId": "unit-a" }` },
            key.toUpperCase()
        );

        expect(repeat.statusCode).toBe(201);
        expect(isRepeat(repeat)).toBe(true);
    });

    it.each([
        { name: "a base", request: training },
        { name: "a saved result", request: claim },
    ])("still needs the account to own the base: $name", async ({ request }) => {
        const app = await startApp();
        const owner = await player(app);
        const { accountId } = await createAccount(app);
        const key = crypto.randomUUID();
        await send(app, owner.headers, request(owner), key);
        await database.execute(
            `update bases set account_id = '${accountId}' where id = '${owner.id}'`
        );

        const repeat = await send(app, owner.headers, request(owner), key);

        expect(repeat.statusCode).toBe(404);
        expect(repeat.json().error).toBe("NOT_FOUND");
        expect(isRepeat(repeat)).toBe(false);
    });
});

async function expectReused(app: FastifyInstance, owner: Player, first: Request, next: Request) {
    const key = crypto.randomUUID();
    expect((await send(app, owner.headers, first, key)).statusCode).toBeLessThan(300);
    const rows = await everyRow();

    const answer = await send(app, owner.headers, next, key);

    expect(answer.statusCode).toBe(409);
    expect(answer.json().error).toBe("IDEMPOTENCY_KEY_REUSED");
    expect(isRepeat(answer)).toBe(false);
    expect(await everyRow()).toEqual(rows);
}

describe("a key on something else is refused and changes nothing", () => {
    it("another body", async () => {
        const app = await startApp();
        const owner = await player(app);

        await expectReused(app, owner, training(owner, 2), training(owner, 1));
    });

    it("another route", async () => {
        const app = await startApp();
        const owner = await player(app);

        await expectReused(app, owner, crate(owner), purchase(owner));
    });

    it("another method of the same route", async () => {
        const app = await startApp();
        const [leader, owner] = [await player(app), await player(app)];
        const founded = await send(app, leader.headers, {
            path: `/bases/${leader.id}/alliance`,
            payload: { name: "Alliance" },
        });
        const join = {
            path: `/bases/${owner.id}/alliance/request`,
            payload: { allianceId: founded.json().id },
        };

        await expectReused(app, owner, join, { ...join, method: "DELETE" });
    });
});

it("keeps the keys of two accounts apart", async () => {
    const app = await startApp();
    const [one, two] = [await player(app), await player(app)];
    const key = crypto.randomUUID();

    const answers = [
        await send(app, one.headers, training(one), key),
        await send(app, two.headers, training(two), key),
    ];

    expect(answers.map(({ statusCode }) => statusCode)).toEqual([201, 201]);
    expect(answers.map(isRepeat)).toEqual([false, false]);
    expect((await two.read()).trainingQueue).toHaveLength(1);
});

describe("a failed action saves nothing, so it runs when it is sent again", () => {
    it("refused", async () => {
        const app = await startApp();
        const owner = await player(app);
        const setAlpha = (alpha: number) =>
            unitOfWork.run(async ({ bases }) => {
                const base = (await bases.findByIdForUpdate(owner.id))!;
                await bases.update({ ...base, resources: { ...base.resources, alpha } });
            });
        await setAlpha(0);
        const key = crypto.randomUUID();
        const rows = await everyRow();

        const refused = await send(app, owner.headers, training(owner), key);
        expect(refused.json().error).toBe("INSUFFICIENT_RESOURCES");
        expect(await everyRow()).toEqual(rows);

        await setAlpha(500);
        const answer = await send(app, owner.headers, training(owner), key);
        expect(answer.statusCode).toBe(201);
        expect(isRepeat(answer)).toBe(false);
    });

    it("over a limit, here while it waits for its base", async () => {
        const [app, hasty] = [
            await startApp(),
            await startApp({ databaseLimits: { lockMs: 200 } }),
        ];
        const owner = await player(app);
        const key = crypto.randomUUID();
        const rows = await everyRow();

        await unitOfWork.run(async ({ bases }) => {
            await bases.lockByIds([owner.id]);
            const busy = await send(hasty, owner.headers, training(owner), key);
            expect(busy.statusCode).toBe(503);
        });
        expect(await everyRow()).toEqual(rows);

        const answer = await send(hasty, owner.headers, training(owner), key);
        expect(answer.statusCode).toBe(201);
        expect(isRepeat(answer)).toBe(false);
    });

    it("on a server that was killed before it committed", async () => {
        const app = await startApp();
        const owner = await player(app);
        const url = new URL(databaseUrl);
        url.searchParams.set("application_name", "killed");
        const server = spawnServer(url.href, { AUTH_SECRET: "test" });
        const address = await server.listening();
        const key = crypto.randomUUID();
        const { path, payload } = training(owner);
        const rows = await everyRow();

        await behindBaseLock(
            database,
            owner.id,
            () => [
                fetch(`${address}${path}`, {
                    method: "POST",
                    headers: {
                        ...owner.headers,
                        "content-type": "application/json",
                        "idempotency-key": key,
                    },
                    body: JSON.stringify(payload),
                }).then(
                    () => "answered",
                    () => "cut off"
                ),
            ],
            async () => {
                server.child.kill("SIGKILL");
                await server.exited;
            }
        ).then((answers) => expect(answers).toEqual(["cut off"]));
        await expectSessions(database, "application_name = 'killed'", 0);

        expect(await everyRow()).toEqual(rows);
        const answer = await send(app, owner.headers, training(owner), key);
        expect(answer.statusCode).toBe(201);
        expect(isRepeat(answer)).toBe(false);
    }, 120_000);
});

describe("two copies of which the first", () => {
    it("fails: the second runs", async () => {
        const [app, other] = [await startApp(), await startApp()];
        const owner = await player(app);
        const key = crypto.randomUUID();
        const resume = await pauseActions();

        const first = send(app, owner.headers, training(owner), key);
        await expectSessions(database, PAUSED, 1);
        const second = untilTaken(() => send(other, owner.headers, training(owner), key));
        await expectSessions(database, WAITS_FOR_KEY, 1);
        expect(await terminateSessions(database, PAUSED)).toBe(1);
        expect((await first).statusCode).toBe(503);
        // Now the second has the key, and stops there as the first did.
        await expectSessions(database, PAUSED, 1);
        await resume();

        const answer = await second;
        expect(answer.statusCode).toBe(201);
        expect(isRepeat(answer)).toBe(false);
        expect((await owner.read()).trainingQueue).toHaveLength(1);
    });

    it("takes too long: the second gives up after a second, and gets the result later", async () => {
        // The ordinary limits are longer than the test.
        const app = await startApp();
        const owner = await player(app);
        const key = crypto.randomUUID();
        const resume = await pauseActions();

        const first = send(app, owner.headers, claim(owner), key);
        await expectSessions(database, PAUSED, 1);
        await expectBriefWait(() => send(app, owner.headers, claim(owner), key));
        await resume();

        expect((await first).statusCode).toBe(200);
        const third = await send(app, owner.headers, claim(owner), key);
        expect(isRepeat(third)).toBe(true);
        expect(third.json()).toEqual((await first).json());
    });

    it("fails, and the second takes too long: the third gives up after a second too", async () => {
        const [app, other] = [await startApp(), await startApp()];
        const owner = await player(app);
        const key = crypto.randomUUID();
        const resume = await pauseActions();

        const first = send(app, owner.headers, training(owner), key);
        await expectSessions(database, PAUSED, 1);
        const second = untilTaken(() => send(other, owner.headers, training(owner), key));
        await expectSessions(database, WAITS_FOR_KEY, 1);
        await terminateSessions(database, PAUSED);
        expect((await first).statusCode).toBe(503);
        await expectSessions(database, PAUSED, 1);
        await expectBriefWait(() => send(app, owner.headers, training(owner), key));
        await resume();

        expect(isRepeat(await second)).toBe(false);
        expect((await owner.read()).trainingQueue).toHaveLength(1);
    });

    it("is another action: the second is refused once the first is done", async () => {
        const app = await startApp();
        const owner = await player(app);
        const key = crypto.randomUUID();
        const resume = await pauseActions();

        const first = send(app, owner.headers, training(owner), key);
        await expectSessions(database, PAUSED, 1);
        const second = untilTaken(() => send(app, owner.headers, crate(owner), key));
        await expectSessions(database, WAITS_FOR_KEY, 1);
        await resume();

        expect((await first).statusCode).toBe(201);
        expect((await second).statusCode).toBe(409);
        expect((await second).json().error).toBe("IDEMPOTENCY_KEY_REUSED");
    });

    it("fails: the second waits as long as ever for what comes after the key", async () => {
        const app = await startApp();
        const owner = await player(app);
        const key = crypto.randomUUID();
        const waitsForBase = `wait_event_type = 'Lock' and query like '%from "bases"%for update'`;
        const held = Promise.withResolvers<void>();
        const release = Promise.withResolvers<void>();
        onTestFinished(() => release.resolve());
        const holder = unitOfWork.run(async ({ bases }) => {
            await bases.lockByIds([owner.id]);
            held.resolve();
            await release.promise;
        });
        await held.promise;

        const first = send(app, owner.headers, training(owner), key);
        await expectSessions(database, waitsForBase, 1);
        let sent = 0;
        const second = untilTaken(() => {
            sent += 1;
            return send(app, owner.headers, training(owner), key);
        });
        await expectSessions(database, WAITS_FOR_KEY, 1);
        await terminateSessions(database, waitsForBase);
        expect((await first).statusCode).toBe(503);
        await expectSessions(database, waitsForBase, 1);
        const sentBefore = sent;
        await expectSessions(
            database,
            `${waitsForBase} and now() - query_start > interval '1500 milliseconds'`,
            1
        );
        release.resolve();
        await holder;

        expect((await second).statusCode).toBe(201);
        // It didn't give up while it waited for the base.
        expect(sent).toBe(sentBefore);
    });
});

it("gives every copy the first one's answer at once, though each still has work to do", async () => {
    const { accountId } = await createAccount(await startApp());
    const action = { accountId, key: crypto.randomUUID(), requestHash: "hash" };
    const claimed = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    const first = unitOfWork.run(async ({ actionKeys }) => {
        await actionKeys.claim(action, now);
        claimed.resolve();
        await finish.promise;
    });
    await claimed.promise;
    // Each copy keeps its transaction open until all have the answer, or one of them failed.
    let answered = 0;
    const all = Promise.withResolvers<void>();
    const copy = () =>
        unitOfWork.run(async ({ actionKeys }) => {
            const saved = await actionKeys.claim(action, now);
            answered += 1;
            if (answered === 3) {
                all.resolve();
            }
            await all.promise;
            return saved?.requestHash;
        });
    // Sent again until the first one ends: a slow machine may need longer to see all three wait.
    let ended = false;
    const untilEnded = (): Promise<string | undefined> =>
        copy().catch((error: unknown) => {
            if (!ended) {
                return untilEnded();
            }
            all.resolve();
            throw error;
        });
    const answers = Promise.allSettled([untilEnded(), untilEnded(), untilEnded()]);
    const justBegun = "now() - query_start < interval '300 milliseconds'";
    await expectSessions(database, `${WAITS_FOR_KEY} and ${justBegun}`, 3);
    ended = true;
    finish.resolve();
    await first;

    const answer = { status: "fulfilled", value: "hash" };
    expect(await answers).toEqual([answer, answer, answer]);
});

it("waits briefly for a key that the first copy wrote in small letters", async () => {
    const app = await startApp();
    const owner = await player(app);
    const key = crypto.randomUUID();
    const resume = await pauseActions();

    const first = send(app, owner.headers, training(owner), key);
    await expectSessions(database, PAUSED, 1);
    await expectBriefWait(() => send(app, owner.headers, training(owner), key.toUpperCase()));
    await resume();

    expect((await first).statusCode).toBe(201);
    expect(isRepeat(await send(app, owner.headers, training(owner), key.toUpperCase()))).toBe(true);
});

it("asks the database once for a key that nobody uses, and twice for one that is saved", async () => {
    const { accountId } = await createAccount(await startApp());
    const action = { accountId, key: crypto.randomUUID(), requestHash: "hash" };
    // The pool gives out the connection that came back last.
    const client = await database.$client.connect();
    const queries = vi.spyOn(client, "query");
    client.release();
    const queriesOf = async (work: (repositories: Repositories) => Promise<unknown>) => {
        queries.mockClear();
        await unitOfWork.run(work);
        return queries.mock.calls.length;
    };

    const without = await queriesOf(async () => null);
    expect(without).toBeGreaterThan(0);
    expect(await queriesOf(({ actionKeys }) => actionKeys.claim(action, now))).toBe(without + 1);
    expect(await queriesOf(({ actionKeys }) => actionKeys.claim(action, now))).toBe(without + 2);
});

/** Sends an action that has to give up after about a second, whatever the ordinary limits. */
async function expectBriefWait(request: () => PromiseLike<Answer>) {
    const sentAt = performance.now();
    const answer = await request();
    const ms = performance.now() - sentAt;

    expect(answer.statusCode, answer.body).toBe(503);
    expect(answer.json().error).toBe("SERVER_BUSY");
    expect(Number(answer.headers["retry-after"])).toBeGreaterThan(0);
    // Not much sooner, or a copy would miss an answer that comes in time.
    expect(ms).toBeGreaterThan(900);
    // With room for a slow machine; the ordinary limits are far longer.
    expect(ms).toBeLessThan(5000);
}

describe("a connection lost in the commit gives a 500, and the same key tells", () => {
    it("that it wasn't saved, by running", async () => {
        const app = await startApp();
        const owner = await player(app);
        const key = crypto.randomUUID();
        const rows = await everyRow();
        const resume = await pauseActions("commit");

        const lost = send(app, owner.headers, training(owner), key);
        await expectSessions(database, `${PAUSED} and query = 'commit'`, 1);
        await terminateSessions(database, PAUSED);
        expect((await lost).statusCode).toBe(500);
        await resume();
        expect(await everyRow()).toEqual(rows);

        const answer = await send(app, owner.headers, training(owner), key);
        expect(answer.statusCode).toBe(201);
        expect(isRepeat(answer)).toBe(false);
    });

    it("that it was saved, by repeating it", async () => {
        const proxy = await startProxy(databaseUrl);
        const app = await startApp({ databaseUrl: proxy.url });
        const owner = await player(app);
        const key = crypto.randomUUID();
        const resume = await pauseActions("commit");

        const lost = send(app, owner.headers, training(owner), key);
        await expectSessions(database, `${PAUSED} and query = 'commit'`, 1);
        proxy.freeze();
        await resume();
        await expect.poll(() => keyRows(key), WAIT).toHaveLength(1);
        proxy.cut();
        expect((await lost).statusCode).toBe(500);

        const answer = await send(app, owner.headers, training(owner), key);
        expect(answer.statusCode).toBe(201);
        expect(isRepeat(answer)).toBe(true);
        expect(answer.json().trainingQueue).toHaveLength(1);
    });
});

describe("the header", () => {
    it("must be there and hold a UUID, of any version", async () => {
        const app = await startApp();
        const owner = await player(app);
        const errorFor = async (key: string) =>
            (await send(app, owner.headers, crate(owner), key)).json().error;
        const rows = await everyRow();

        const missing = await app.inject({
            method: "POST",
            url: crate(owner).path,
            headers: owner.headers,
        });
        expect(missing.statusCode).toBe(400);
        expect(missing.json().error).toBe("IDEMPOTENCY_KEY_REQUIRED");
        expect(await errorFor("tap-1")).toBe("BAD_REQUEST");
        expect(await errorFor(`${crypto.randomUUID()}, ${crypto.randomUUID()}`)).toBe(
            "BAD_REQUEST"
        );
        expect(await everyRow()).toEqual(rows);

        const versionless = "01234567-89ab-cdef-0123-456789abcdef";
        expect((await send(app, owner.headers, crate(owner), versionless)).statusCode).toBe(200);
    });

    it("isn't asked of a caller without an account", async () => {
        const app = await startApp();

        const answer = await app.inject({ method: "POST", url: "/bases" });

        expect(answer.statusCode).toBe(401);
    });
});

/** The changing routes that take no key: not a player's, or safe to repeat without one. */
const ROUTES_WITHOUT_KEY = [
    "POST /accounts",
    "POST /auth/logout",
    "POST /auth/refresh",
    "POST /auth/sign-out-everywhere",
    "POST /auth/sign-in",
    "POST /accounts/me/deletion",
    "DELETE /accounts/me/deletion",
    "POST /bases/:baseId/receipts",
    "POST /bases/:baseId/chat/:kind/read",
    "POST /bases/:baseId/chat/direct/:otherBaseId/read",
    "POST /admin/accounts/:accountId/ban",
    "DELETE /admin/accounts/:accountId/ban",
    "POST /admin/accounts/:accountId/deletion",
    "POST /admin/event-windows",
    "DELETE /admin/event-windows/:windowId",
    "POST /admin/arrivals/:arrivalId/cancel",
    "POST /admin/event-schedules",
    "DELETE /admin/event-schedules/:scheduleId",
    "POST /admin/event-schedules/:scheduleId/stop",
    "PUT /admin/event-schedules/:scheduleId/slots/:offsetSeconds/choice",
    "POST /admin/worlds",
    "POST /admin/matches",
    "POST /admin/seasons",
    "POST /admin/seasons/:seasonId/close",
    "POST /maintenance/prune",
];

it("takes a key on every changing route, but for the ones listed", async () => {
    const app = await startApp();
    const routes = await routesOf(app);
    expect(routes).toContain("GET /bases/:baseId/quests");
    expect(routes).toContain("POST /bases/:baseId/quests/:questId/claim");

    const withoutKey: Array<string> = [];
    for (const method of CHANGING_METHODS) {
        for (const route of routes.filter((name) => name.startsWith(`${method} `))) {
            // An account of its own, as a route without a key may end its session.
            const { headers } = await createAccount(app);
            const answer = await app.inject({
                method,
                url: route.slice(method.length + 1).replaceAll(/:\w+/g, crypto.randomUUID()),
                headers,
            });
            if (answer.body === "" || answer.json().error !== "IDEMPOTENCY_KEY_REQUIRED") {
                withoutKey.push(route);
            }
        }
    }

    expect(withoutKey.toSorted()).toEqual(ROUTES_WITHOUT_KEY.toSorted());
});

/** The API with one more route, made by mistake. */
async function startWithMistake(
    handler: (services: Services, accountId: string, baseId: string) => unknown
): Promise<FastifyInstance> {
    await (await startApp()).close();
    const services = createServices({
        pack: loadContentPack(contentPackDir),
        packIdentity: unbootedPack,
        clock: { now: () => now },
        random: cryptoRandom,
        unitOfWork,
        domainEvents: new DomainEventBus(() => {}),
        auth: TEST_AUTH,
    });
    const app = buildApi(services, TEST_API);
    onTestFinished(() => app.close());
    // The account comes in the path: reading the session inside the action would be a mistake too.
    app.post<{ Params: { accountId: string; baseId: string } }>(
        "/mistake/:accountId/:baseId",
        async ({ params }) => handler(services, params.accountId, params.baseId)
    );

    return app;
}

const mistake = ({ accountId, id }: Player): Request => ({ path: `/mistake/${accountId}/${id}` });

describe("a route that would change something without its key fails", () => {
    it("before it starts", async () => {
        const app = await startWithMistake((services, _accountId, baseId) =>
            services.profiles.resetProfile(baseId)
        );
        const owner = await player(app);
        const rows = await everyRow();

        const answer = await send(app, owner.headers, mistake(owner));

        expect(answer.statusCode).toBe(500);
        expect(answer.json()).toEqual({ error: "INTERNAL" });
        expect(await everyRow()).toEqual(rows);
    });

    it("also when it is the second change of one action", async () => {
        const app = await startWithMistake(async (services, accountId, baseId) => {
            await services.bases.startTraining(accountId, baseId, "unit-a", 1);
            return services.bases.useItem(accountId, baseId, "crate-alpha", {});
        });
        const owner = await player(app);

        const answer = await send(app, owner.headers, mistake(owner));

        expect(answer.statusCode).toBe(500);
        expect(await owner.read()).toMatchObject({ items: { "crate-alpha": 2 } });
    });
});

const prune = async (app: FastifyInstance) => {
    const answer = await app.inject({
        method: "POST",
        url: "/maintenance/prune",
        headers: { authorization: "Bearer maintenance" },
    });
    expect(answer.statusCode).toBe(200);

    return answer.json();
};

describe("maintenance", () => {
    it("deletes a key that is older than 24 hours by the engine's clock", async () => {
        const app = await startApp();
        const owner = await player(app);
        await prune(app);
        await database.execute("delete from action_keys");
        const key = crypto.randomUUID();
        await send(app, owner.headers, crate(owner), key);

        now = addSeconds(start, DAY_SECONDS);
        expect(await prune(app)).toMatchObject({ actionKeys: 0 });
        expect(isRepeat(await send(app, owner.headers, crate(owner), key))).toBe(true);

        now = addSeconds(start, DAY_SECONDS + 1);
        expect(await prune(app)).toMatchObject({ actionKeys: 1 });
        expect(await keyRows(key)).toEqual([]);
        const again = await send(app, owner.headers, crate(owner), key);
        expect(again.statusCode).toBe(200);
        expect(isRepeat(again)).toBe(false);
    });

    it("deletes in batches, beside a request in progress and past a key in use", async () => {
        const app = await startApp({ databaseLimits: { lockMs: 200 } });
        const { accountId } = await createAccount(app);
        await database.execute(`
            insert into action_keys (account_id, key, request_hash, created_at)
            select '${accountId}', gen_random_uuid(), '', timestamptz '2025-12-01' + n * interval '1 s'
            from generate_series(1, 2500) n;
            create table batches (transaction bigint, size int);
            create function record_batch() returns trigger language plpgsql as $$ begin
                insert into batches select txid_current(), count(*) from deleted;
                return null;
            end $$;
            create trigger record_batch after delete on action_keys
                referencing old table as deleted
                for each statement execute function record_batch();
        `);
        const request = await database.$client.connect();
        onTestFinished(() => request.release());
        await request.query("begin; select pg_advisory_xact_lock_shared(4000000001)");
        await request.query("select * from action_keys order by created_at limit 1 for key share");

        const counts = await prune(app);
        await request.query("rollback");

        expect(counts).toMatchObject({ actionKeys: 2499 });
        // Every step that waits for requests to finish gave way to this one.
        expect(counts.skippedSteps).toBeGreaterThan(0);
        const { rows } = await database.execute<{ size: number }>(
            "select sum(size)::int as size from batches group by transaction order by size desc"
        );
        expect(rows.map(({ size }) => size)).toEqual([1000, 1000, 499]);
    });
});

it("doesn't speed up the next job with an action meant for one that has ended", async () => {
    const app = await startApp();
    const owner = await player(app);
    const started = await send(app, owner.headers, training(owner, 1));
    const jobId = started.json().trainingQueue[0].id;
    now = addSeconds(now, 30);
    const next = (await send(app, owner.headers, training(owner, 1))).json().trainingQueue;
    expect(next).toHaveLength(1);

    const answer = await send(app, owner.headers, {
        path: `/bases/${owner.id}/items/speedup-1m/use`,
        payload: { target: { queue: "training", jobId } },
    });

    expect(answer.statusCode).toBe(400);
    expect(answer.json().error).toBe("INVALID_TARGET");
    expect(await owner.read()).toMatchObject({ trainingQueue: next, items: { "speedup-1m": 2 } });
});
