import { createServer } from "node:net";
import { fileURLToPath } from "node:url";

import { ServerBusy, type Repositories } from "@4x-engine/core";
import {
    connect,
    PgUnitOfWork,
    type Connection,
    type DatabaseLimits,
} from "@4x-engine/persistence";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";

import type { AppConfig } from "../src/app.js";
import { createAccount } from "./accounts.js";
import { spawnServer } from "./server-process.js";
import { createApp } from "./test-app.js";
import {
    connectForTest,
    expectSessions,
    slowDownAccounts,
    startPostgres,
    startProxy,
    terminateSessions,
    WAIT,
} from "./test-database.js";

const contentPackDir = fileURLToPath(new URL("../../../content/fixture", import.meta.url));

vi.setConfig({ testTimeout: 30_000, hookTimeout: 60_000 });

/** In seconds. Longer than a test may take, so a limit must cut it short. */
const FOREVER = 60;

/** No other limit may step in for the one a test sets. */
const PATIENT: DatabaseLimits = {
    connectionMs: FOREVER * 1000,
    queryMs: FOREVER * 1000,
    lockMs: FOREVER * 1000,
    transactionMs: FOREVER * 1000,
    longTransactionMs: FOREVER * 1000,
    idleTransactionMs: FOREVER * 1000,
};

let postgres: Awaited<ReturnType<typeof startPostgres>>;
let databaseUrl: string;
/** The test's own way in. Its sessions have no limits. */
let database: Connection["db"];

beforeAll(async () => {
    postgres = await startPostgres();
}, 120_000);

afterAll(() => postgres?.stop());

beforeEach(async () => {
    databaseUrl = await postgres.createDatabase();
    database = connectForTest(databaseUrl);
});

/** An app whose only connection must come back for the next request to work. */
async function startApp(
    databaseLimits: Partial<DatabaseLimits> = {},
    config: Partial<AppConfig> = {}
): Promise<FastifyInstance> {
    const app = await createApp({
        databaseUrl,
        contentPackDir,
        authSecret: "test",
        databasePoolSize: 1,
        databaseLimits: { ...PATIENT, ...databaseLimits },
        ...config,
    });
    onTestFinished(() => app.close());
    await slowDownAccounts(database);

    return app;
}

/** Creates an account whose session has `label` as its device label (see slowDownAccounts). */
const signUp = (app: FastifyInstance, label: string) =>
    app.inject({ method: "POST", url: "/accounts", payload: { deviceLabel: label } });

type Answer = Awaited<ReturnType<typeof signUp>>;

function expectBusy(answer: Answer) {
    expect(answer.statusCode).toBe(503);
    expect(answer.headers["retry-after"]).toBe("2");
    expect(answer.json()).toEqual({ error: "SERVER_BUSY", message: expect.any(String) });
}

/** The device labels of the saved accounts' sessions. */
async function accountNames(): Promise<Array<unknown>> {
    const { rows } = await database.execute<{ label: string }>(
        "select device_label as label from accounts join sessions on account_id = accounts.id"
    );
    return rows.map(({ label }) => label);
}

/** Work that does nothing but run `query`. Repositories have no way to run any SQL. */
const running =
    (query: string) =>
    async ({ accounts }: Repositories): Promise<Array<Record<string, unknown>>> => {
        const db: Connection["db"] = Reflect.get(accounts, "db");
        return (await db.execute(query)).rows;
    };

describe("a request over a limit returns 503 and gives its connection back", () => {
    it("one query", async () => {
        const app = await startApp({ queryMs: 1000 });

        expectBusy(await signUp(app, `sleep ${FOREVER}`));
        expect((await signUp(app, "next")).statusCode).toBe(201);
        expect(await accountNames()).toEqual(["next"]);
    });

    it("a lock", async () => {
        const app = await startApp({ lockMs: 1000 });
        const holder = await database.$client.connect();
        await holder.query("begin; lock table accounts in access exclusive mode");
        try {
            expectBusy(await signUp(app, "waiting"));
        } finally {
            await holder.query("rollback");
            holder.release();
        }

        expect((await signUp(app, "next")).statusCode).toBe(201);
    });

    it("a transaction, which costs the connection", async () => {
        const app = await startApp({ transactionMs: 1000 });

        expectBusy(await signUp(app, `sleep ${FOREVER}`));
        expect((await signUp(app, "next")).statusCode).toBe(201);
        expect(await accountNames()).toEqual(["next"]);
    });

    it("the wait for a connection", async () => {
        const app = await startApp({ connectionMs: 1000 });
        const holder = await database.$client.connect();
        await holder.query("begin; lock table accounts in access exclusive mode");
        const first = signUp(app, "first");
        try {
            await expectSessions(database, "wait_event_type = 'Lock'", 1);
            expectBusy(await signUp(app, "second"));
        } finally {
            await holder.query("rollback");
            holder.release();
        }

        expect((await first).statusCode).toBe(201);
        expect((await signUp(app, "next")).statusCode).toBe(201);
    });

    it("a commit, which then saves nothing", async () => {
        const app = await startApp({ transactionMs: 1000 });

        expectBusy(await signUp(app, `commit ${FOREVER}`));
        expect(await accountNames()).toEqual([]);
    });
});

it("names the limit that was hit", async () => {
    const reasonOf = async (limits: Partial<DatabaseLimits>, query: string) => {
        const work = new PgUnitOfWork(database, { ...PATIENT, ...limits });
        const error: unknown = await work.run(running(query)).catch((reason: unknown) => reason);
        return error instanceof ServerBusy ? error.reason : error;
    };
    const sleep = `select pg_sleep(${FOREVER})`;
    const holder = await database.$client.connect();
    await holder.query("select pg_advisory_lock(1)");

    expect(await reasonOf({ queryMs: 300 }, sleep)).toBe("query_limit");
    expect(await reasonOf({ transactionMs: 300 }, sleep)).toBe("transaction_limit");
    expect(await reasonOf({ lockMs: 300 }, "select pg_advisory_lock(1)")).toBe("lock_limit");

    await holder.query("select pg_advisory_unlock(1)");
    holder.release();
});

it("ends a transaction that sits idle, whose connection then leaves the pool", async () => {
    const pool = connectForTest(databaseUrl, { poolSize: 1 });
    const transactions = new PgUnitOfWork(pool, {
        ...PATIENT,
        idleTransactionMs: 500,
    });

    const idle = transactions.run(async (repositories) => {
        await running("select 1")(repositories);
        await expectSessions(database, "state = 'idle in transaction'", 0);
        return running("select 1")(repositories);
    });

    await expect(idle).rejects.toMatchObject({
        code: "SERVER_BUSY",
        reason: "idle_transaction_limit",
    });
    expect(pool.$client.totalCount).toBe(0);
    expect(await transactions.run(running("select 1 as one"))).toEqual([{ one: 1 }]);
});

describe("work that notes its failure", () => {
    const pid = "select pg_backend_pid() as pid";
    const hang = `select pg_sleep(${FOREVER})`;
    const never = new Promise<never>(() => {});

    it.each([
        ["a query hangs", { transactionMs: 4_000 }, () => running(hang), "transaction_limit"],
        [
            "it goes on after its time",
            { transactionMs: 4_000 },
            () => async (repositories: Repositories) => {
                for (;;) {
                    await running("select 1")(repositories);
                }
            },
            "transaction_limit",
        ],
        [
            "it hides that its time is over",
            { transactionMs: 4_000 },
            () => (repositories: Repositories) => running(hang)(repositories).catch(() => []),
            "transaction_limit",
        ],
        ["it sits idle", { idleTransactionMs: 4_000 }, () => () => never, "idle_transaction_limit"],
        ["a query is too long", { queryMs: 500 }, () => running(hang), "query_limit"],
    ] as const)(
        "notes it in the same transaction, before that is over, when %s",
        async (_when, limits, work, reason) => {
            await database.execute("create table notes (note text)");
            const pool = connectForTest(databaseUrl, { poolSize: 1 });
            const transactions = new PgUnitOfWork(pool, { ...PATIENT, ...limits });
            let before: unknown;

            const noted = await transactions.runNoting(
                async (repositories, keepLocks) => {
                    before = await running(pid)(repositories);
                    await keepLocks();
                    await running("insert into notes values ('work')")(repositories);
                    return work()(repositories);
                },
                async (error, repositories) => {
                    expect(error).toMatchObject({ code: "SERVER_BUSY", reason });
                    await running("insert into notes values ('failure')")(repositories);
                    return running(pid)(repositories);
                }
            );

            expect(noted).toEqual(before);
            expect(pool.$client.totalCount).toBe(1);
            expect((await database.execute("select note from notes")).rows).toEqual([
                { note: "failure" },
            ]);
        }
    );

    it("has limits of its own only from its savepoint on, and other work none", async () => {
        const limit = running(
            "select setting::int as ms from pg_settings where name = 'statement_timeout'"
        );
        const transactions = new PgUnitOfWork(database, { ...PATIENT, transactionMs: 40_000 });
        const ordinary = [{ ms: PATIENT.queryMs }];

        expect(await transactions.run(limit)).toEqual(ordinary);
        await transactions.runNoting(
            async (repositories, keepLocks) => {
                expect(await limit(repositories)).toEqual(ordinary);
                await keepLocks();
                const [{ ms }] = await limit(repositories);
                // Two of the 40 seconds are for its note.
                expect(ms).toBeLessThanOrEqual(38_000);
                throw new Error("told to fail");
            },
            async (_error, repositories) => {
                expect(await limit(repositories)).toEqual(ordinary);
                return [];
            }
        );
    });
});

describe("long work", () => {
    const limits = { ...PATIENT, transactionMs: 300 };
    const sleep = running("select pg_sleep(1)");

    it("may run past the ordinary limit, and leaves nothing changed on its connection", async () => {
        const pool = connectForTest(databaseUrl, { poolSize: 1 });
        const transactions = new PgUnitOfWork(pool, limits);
        const settings = `
            select pg_backend_pid() as pid, current_setting('transaction_timeout') as transaction,
                current_setting('statement_timeout') as statement,
                current_setting('lock_timeout') as lock,
                current_setting('idle_in_transaction_session_timeout') as idle`;
        const before = (await pool.execute(settings)).rows;
        expect(before).toMatchObject([{ transaction: "0", statement: "0", lock: "0", idle: "0" }]);

        await transactions.runLong(sleep);
        await transactions.runAlone(sleep);

        expect((await pool.execute(settings)).rows).toEqual(before);
        await expect(transactions.run(sleep)).rejects.toMatchObject({
            reason: "transaction_limit",
        });
    });

    it("has its own limit", async () => {
        const transactions = new PgUnitOfWork(database, { ...limits, longTransactionMs: 300 });

        await expect(transactions.runLong(sleep)).rejects.toMatchObject({
            reason: "transaction_limit",
        });
    });

    it("lets one query take as long as the transaction may", async () => {
        const transactions = new PgUnitOfWork(database, { ...PATIENT, queryMs: 300 });

        await transactions.runLong(sleep);
        await transactions.runAlone(sleep);
        await expect(transactions.run(sleep)).rejects.toMatchObject({ reason: "query_limit" });
    });

    it("isn't cut short by a limit set on the database itself", async () => {
        const name = new URL(databaseUrl).pathname.slice(1);
        await database.execute(`alter database ${name} set transaction_timeout = 300`);

        await new PgUnitOfWork(connectForTest(databaseUrl), limits).runLong(sleep);
    });

    it("includes freezing an event's rankings", async () => {
        let now = Date.parse("2026-01-01T00:00:00Z");
        const app = await startApp(
            { transactionMs: 2000 },
            {
                adminToken: "admin",
                maintenanceToken: "maintenance",
                clock: { now: () => new Date(now) },
            }
        );
        const { headers } = await createAccount(app);
        const window = await app.inject({
            method: "POST",
            url: "/admin/event-windows",
            headers: { authorization: "Bearer admin", "x-admin-actor": "operator" },
            payload: { templateId: "gather-sprint", startsAt: new Date(now).toISOString() },
        });
        expect(window.statusCode).toBe(201);
        await database.execute(`
            create function sleep() returns trigger language plpgsql as
                $$ begin perform pg_sleep(3); return new; end $$;
            create trigger slow before insert on event_results
                for each row execute function sleep();
        `);
        now += 2 * 60 * 60 * 1000;

        const pass = await app.inject({
            method: "POST",
            url: "/maintenance/prune",
            headers: { authorization: "Bearer maintenance" },
        });
        expect(pass.json()).toMatchObject({ frozenWindows: 1 });
        const board = await app.inject({
            method: "GET",
            url: `/events/${window.json().id}/leaderboard?scope=world`,
            headers,
        });

        expect(board.json()).toMatchObject({ final: true });
    });
});

it("applies no limit to migrating, or to waiting for another server's", async () => {
    const tiny: DatabaseLimits = {
        connectionMs: 400,
        queryMs: 400,
        lockMs: 400,
        transactionMs: 400,
        longTransactionMs: 400,
        idleTransactionMs: 400,
    };
    // Holds the schema Drizzle creates first. One app waits for it, the other for its turn.
    const blocker = await database.$client.connect();
    await blocker.query("begin; create schema drizzle");
    const apps = Promise.all(
        [1, 2].map(() =>
            createApp({
                databaseUrl,
                contentPackDir,
                authSecret: "test",
                databaseLimits: tiny,
            })
        )
    );
    onTestFinished(async () => {
        for (const app of await apps) {
            await app.close();
        }
    });
    try {
        await expectSessions(
            database,
            "wait_event_type = 'Lock' and clock_timestamp() - query_start > interval '1 second'",
            2
        );
    } finally {
        await blocker.query("rollback");
        blocker.release();
    }

    await expect(apps).resolves.toHaveLength(2);
});

describe("a lost connection", () => {
    it("in use returns 503, and the next request gets a new one", async () => {
        const app = await startApp();
        const lost = signUp(app, `sleep ${FOREVER}`);
        await expectSessions(database, "wait_event = 'PgSleep'", 1);

        expect(await terminateSessions(database, "wait_event = 'PgSleep'")).toBe(1);

        expectBusy(await lost);
        expect((await signUp(app, "next")).statusCode).toBe(201);
    });

    it("in the commit returns 500, because the commit may have gone through", async () => {
        const app = await startApp();
        const lost = signUp(app, `commit ${FOREVER}`);
        await expectSessions(database, "wait_event = 'PgSleep'", 1);

        await terminateSessions(database, "wait_event = 'PgSleep'");

        const answer = await lost;
        expect(answer.statusCode).toBe(500);
        expect(answer.json()).toEqual({ error: "INTERNAL" });
        expect((await signUp(app, "next")).statusCode).toBe(201);
    });

    it("leaves the pool, and a failed rollback doesn't hide the first error", async () => {
        const pool = connectForTest(databaseUrl, { poolSize: 1 });
        const transactions = new PgUnitOfWork(pool);

        const failing = transactions.run(async () => {
            await terminateSessions(database, "state = 'idle in transaction'");
            throw new Error("the first error");
        });

        await expect(failing).rejects.toThrow("the first error");
        expect(pool.$client.totalCount).toBe(0);
        expect(await transactions.run(running("select 1 as one"))).toEqual([{ one: 1 }]);
    });

    it("while idle or in use doesn't stop the server process", async () => {
        const server = spawnServer(databaseUrl);
        const url = await server.listening();
        await slowDownAccounts(database);
        const create = (label: string) =>
            fetch(`${url}/accounts`, {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({ deviceLabel: label }),
            });
        expect((await create("first")).status).toBe(201);

        expect(await terminateSessions(database, "state = 'idle'")).toBeGreaterThan(0);
        await expect.poll(server.output, WAIT).toContain("lost an idle database connection");
        expect((await create("second")).status).toBe(201);

        const lost = create(`sleep ${FOREVER}`);
        await expectSessions(database, "wait_event = 'PgSleep'", 1);
        await terminateSessions(database, "wait_event = 'PgSleep'");
        expect((await lost).status).toBe(503);
        await expect.poll(server.output, WAIT).toContain('"reason":"connection_lost"');

        expect((await create("third")).status).toBe(201);
        expect(server.isRunning()).toBe(true);
    }, 120_000);
});

describe("a database that stops answering", () => {
    it("ends the request with 503, and requests work again once it answers", async () => {
        const proxy = await startProxy(databaseUrl);
        const app = await startApp({ transactionMs: 1000 }, { databaseUrl: proxy.url });
        expect((await signUp(app, "first")).statusCode).toBe(201);

        proxy.freeze();
        expectBusy(await signUp(app, "lost"));
        proxy.thaw();

        expect((await signUp(app, "next")).statusCode).toBe(201);
        expect(await accountNames()).toEqual(["first", "next"]);
    });

    it("during the commit isn't SERVER_BUSY, because the commit may have gone through", async () => {
        const proxy = await startProxy(databaseUrl);
        const transactions = new PgUnitOfWork(connectForTest(proxy.url), {
            ...PATIENT,
            transactionMs: 1000,
        });

        const error: unknown = await transactions
            .run(async () => proxy.freeze())
            .catch((reason: unknown) => reason);

        expect(error).toBeInstanceOf(Error);
        expect(error).not.toBeInstanceOf(ServerBusy);
    });

    it("names the reason, also for long work, and drops the connection", async () => {
        const proxy = await startProxy(databaseUrl);
        const pool = connectForTest(proxy.url, { poolSize: 1 });
        const transactions = new PgUnitOfWork(pool, { ...PATIENT, longTransactionMs: 1000 });

        const long = transactions.runLong(async (repositories) => {
            proxy.freeze();
            return running("select 1")(repositories);
        });

        await expect(long).rejects.toMatchObject({ reason: "database_silent" });
        expect(pool.$client.totalCount).toBe(0);
    });

    it("can't hold up a rollback, or the closing of the pool", async () => {
        const proxy = await startProxy(databaseUrl);
        const { db, close } = connect(proxy.url);
        const transactions = new PgUnitOfWork(db, { ...PATIENT, transactionMs: 1000 });
        let closed: Promise<void> | undefined;

        const failing = transactions.run(async () => {
            proxy.freeze();
            closed = close();
            throw new Error("the first error");
        });

        await expect(failing).rejects.toThrow("the first error");
        await closed;
    });
});

/** Does nothing in a transaction on whatever listens at `port`. */
const reach = (port: number) =>
    new PgUnitOfWork(
        connectForTest(`postgres://user:password@127.0.0.1:${port}/game`, { connectionMs: 300 })
    ).run(async () => {});

it("says the server is busy when the database is unreachable or doesn't answer", async () => {
    const silent = createServer((socket) => socket.resume());
    await new Promise<void>((resolve) => silent.listen(0, "127.0.0.1", resolve));
    const address = silent.address();
    const port = address !== null && typeof address === "object" ? address.port : 0;

    await expect(reach(port)).rejects.toMatchObject({ reason: "connection_limit" });

    await new Promise<unknown>((resolve) => silent.close(resolve));
    await expect(reach(port)).rejects.toMatchObject({ reason: "database_unreachable" });
});

it("doesn't turn other errors into SERVER_BUSY", async () => {
    const app = await startApp();
    expect((await signUp(app, "fail")).statusCode).toBe(500);

    const wrongPassword = new URL(databaseUrl);
    wrongPassword.password = "wrong";
    const refused = new PgUnitOfWork(connectForTest(wrongPassword.href)).run(async () => {});
    await expect(refused).rejects.toMatchObject({ code: "28P01" });
});

it("fails work that caught a failed query, whose commit then saves nothing", async () => {
    await database.execute("create table saved (name text)");
    const transactions = new PgUnitOfWork(database);

    const swallowed = transactions.run(async (repositories) => {
        await running("insert into saved values ('lost')")(repositories);
        await running("select 1 / 0")(repositories).catch(() => []);
        return "saved";
    });

    await expect(swallowed).rejects.toThrow("its commit rolled it back");
    expect((await database.execute("select name from saved")).rows).toEqual([]);
});

it("leaves the founding retry loops at once", async () => {
    const app = await startApp({ queryMs: 1000 });
    const { headers } = await createAccount(app);
    // A sequence keeps counting when the transaction is rolled back.
    await database.execute(`
        create sequence attempts;
        create function stall() returns trigger language plpgsql as
            $$ begin perform nextval('attempts'), pg_sleep(${FOREVER}); return new; end $$;
        create trigger slow before insert on bases for each row execute function stall();
    `);

    const founded = await app.inject({ method: "POST", url: "/bases", headers });

    expectBusy(founded);
    const { rows } = await database.execute("select last_value::int as count from attempts");
    expect(rows).toEqual([{ count: 1 }]);
});
