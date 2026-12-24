import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";

import {
    DomainEventBus,
    PlayerActions,
    type ActionRepositories,
    type DomainEventType,
    type MarchDispatched,
} from "@4x-engine/application";
import { RetryWork, type Repositories } from "@4x-engine/core";
import {
    PgUnitOfWork,
    runMigrations,
    type Connection,
    type DatabaseLimits,
} from "@4x-engine/persistence";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { loadContentPack, systemClock } from "../src/app.js";
import { createApp } from "./test-app.js";
import {
    connectForTest,
    expectSessions,
    slowDownAccounts,
    startPostgres,
    terminateSessions,
    WAIT,
} from "./test-database.js";

vi.setConfig({ testTimeout: 30_000, hookTimeout: 60_000 });

/** Longer than a test may take, so only the limit a test sets can step in. */
const PATIENT: DatabaseLimits = {
    connectionMs: 60_000,
    queryMs: 60_000,
    lockMs: 60_000,
    transactionMs: 60_000,
    longTransactionMs: 60_000,
    idleTransactionMs: 60_000,
};

const contentPackDir = fileURLToPath(new URL("../../../content/fixture", import.meta.url));
const pack = loadContentPack(contentPackDir);
const accountId = randomUUID();

let postgres: Awaited<ReturnType<typeof startPostgres>>;
let databaseUrl: string;
/** The test's own way in. */
let database: Connection["db"];

beforeAll(async () => {
    postgres = await startPostgres();
}, 120_000);

afterAll(() => postgres?.stop());

beforeEach(async () => {
    databaseUrl = await postgres.createDatabase();
    database = connectForTest(databaseUrl);
    await runMigrations(database);
});

/** A payload with nothing but its march id to tell it apart. */
function dispatched(marchId: string): MarchDispatched {
    const at = new Date("2026-01-01T00:00:00Z");
    return {
        marchId,
        baseId: randomUUID(),
        target: { spawnId: "spawn-1" },
        rally: null,
        arrivesAt: at,
        returnsAt: at,
    };
}

/**
 * Writes an account in the transaction of `repositories`, and a session whose device label is
 * `name` (see slowDownAccounts).
 */
async function writeAccount({ accounts, sessions }: Repositories, name: string) {
    const account = { id: randomUUID(), createdAt: new Date() };
    await accounts.create(account);
    await sessions.create(
        {
            id: randomUUID(),
            accountId: account.id,
            createdAt: account.createdAt,
            lastRefreshedAt: account.createdAt,
            revokedAt: null,
            revokeReason: null,
            deviceLabel: name,
        },
        "unused"
    );
}

/** The names `writeAccount` wrote, of the accounts that are saved. */
async function accountNames(): Promise<Array<string>> {
    const { rows } = await database.execute<{ name: string }>(
        "select device_label as name from sessions order by device_label"
    );
    return rows.map(({ name }) => name);
}

async function actionKeyCount(): Promise<number> {
    const { rows } = await database.execute<{ count: number }>(
        "select count(*)::int as count from action_keys"
    );
    return rows[0].count;
}

/** Work that does nothing but run `query`. Repositories have no way to run any SQL. */
function run({ accounts }: Repositories, query: string) {
    const db: Connection["db"] = Reflect.get(accounts, "db");
    return db.execute(query);
}

/** A promise and the function that resolves it. */
function gate(): { opened: Promise<void>; open: () => void } {
    const { promise, resolve } = Promise.withResolvers<void>();
    return { opened: promise, open: () => resolve() };
}

/** A server's actions and bus on a pool of its own, with what it reports. */
function startServer(limits: Partial<DatabaseLimits> = {}, poolSize?: number) {
    const failures: Array<{ error: unknown; type: DomainEventType }> = [];
    const bus = new DomainEventBus((error, type) => failures.push({ error, type }));
    const unitOfWork = new PgUnitOfWork(connectForTest(databaseUrl, { poolSize }), {
        ...PATIENT,
        ...limits,
    });
    const actions = new PlayerActions(pack, systemClock, unitOfWork, bus);
    let repeats = 0;

    /** Carries out `work` as a player's action with `key`. A repeat answers "repeat". */
    const act = (work: (repositories: ActionRepositories) => Promise<string>, key = randomUUID()) =>
        actions.within(
            { accountId, key, requestHash: "the same request" },
            () => (repeats += 1),
            () =>
                actions.run(
                    async (repositories) => ({ answer: await work(repositories), saved: null }),
                    async () => "repeat"
                )
        );

    return { bus, failures, act, repeats: () => repeats };
}

/** Publishes one march.dispatched for each id, then returns "done". */
const publishing =
    (...marchIds: Array<string>) =>
    async ({ domainEvents }: ActionRepositories) => {
        for (const marchId of marchIds) {
            domainEvents.publish("march.dispatched", dispatched(marchId));
        }
        return "done";
    };

describe("a listener", () => {
    it("writes in the action's transaction, which commits it", async () => {
        const { bus, act } = startServer();
        bus.listen("march.dispatched", ({ payload }, { repositories }) =>
            writeAccount(repositories, payload.marchId)
        );

        expect(await act(publishing("first", "second"))).toBe("done");

        expect(await accountNames()).toEqual(["first", "second"]);
    });

    it("writes nothing when the action fails afterwards", async () => {
        const { bus, act } = startServer();
        bus.listen("march.dispatched", ({ payload }, { repositories }) =>
            writeAccount(repositories, payload.marchId)
        );
        bus.listen("march.dispatched", () => {
            throw new Error("the action fails");
        });

        await expect(act(publishing("lost"))).rejects.toThrow("the action fails");

        expect(await accountNames()).toEqual([]);
        expect(await actionKeyCount()).toBe(0);
    });

    it("gets nothing from work that fails", async () => {
        const { bus, act } = startServer();
        const listener = vi.fn();
        bus.listen("march.dispatched", listener);

        const failing = act(async (repositories) => {
            await publishing("lost")(repositories);
            throw new Error("the work fails");
        });

        await expect(failing).rejects.toThrow("the work fails");
        expect(listener).not.toHaveBeenCalled();
    });

    it("runs after the work, in the order of registration, each event in turn", async () => {
        const { bus, act } = startServer();
        const calls: Array<string> = [];
        bus.listen(
            "march.dispatched",
            ({ payload }) => void calls.push(`first ${payload.marchId}`)
        );
        bus.listen("march.dispatched", async ({ payload }) => {
            await Promise.resolve();
            calls.push(`second ${payload.marchId}`);
        });

        await act(async (repositories) => {
            await publishing("a", "b")(repositories);
            calls.push("work done");
            return "done";
        });

        expect(calls).toEqual(["work done", "first a", "second a", "first b", "second b"]);
    });

    it("of one action never gets the events of another running at the same time", async () => {
        const { bus, act } = startServer();
        const delivered: Array<Array<string>> = [];
        let current: Array<string> = [];
        bus.listen("march.dispatched", ({ payload }, { repositories }) => {
            current.push(payload.marchId);
            return writeAccount(repositories, payload.marchId);
        });
        const first = gate();

        const slow = act(async (repositories) => {
            await publishing("slow")(repositories);
            await first.opened;
            return "slow";
        });
        await act(async (repositories) => {
            current = [];
            await publishing("fast")(repositories);
            return "fast";
        });
        delivered.push(current);
        current = [];
        first.open();
        await slow;
        delivered.push(current);

        expect(delivered).toEqual([["fast"], ["slow"]]);
        expect(await accountNames()).toEqual(["fast", "slow"]);
    });
});

describe("before-commit work", () => {
    it("runs in the transaction once every listener of every event has run", async () => {
        const { bus, act } = startServer();
        const calls: Array<string> = [];
        bus.listen("march.dispatched", ({ payload }, { beforeCommit }) => {
            calls.push(`listener ${payload.marchId}`);
            beforeCommit(() => void calls.push(`asked by ${payload.marchId}`));
        });
        bus.listen("march.dispatched", ({ payload }, { repositories, beforeCommit }) => {
            calls.push(`second ${payload.marchId}`);
            beforeCommit(async () => {
                calls.push(`write ${payload.marchId}`);
                await writeAccount(repositories, payload.marchId);
            });
        });

        await act(publishing("a", "b"));

        expect(calls).toEqual([
            "listener a",
            "second a",
            "listener b",
            "second b",
            "asked by a",
            "write a",
            "asked by b",
            "write b",
        ]);
        expect(await accountNames()).toEqual(["a", "b"]);
    });

    it("that throws fails the action, with every write of its listeners", async () => {
        const { bus, act } = startServer();
        bus.listen("march.dispatched", async ({ payload }, { repositories, beforeCommit }) => {
            await writeAccount(repositories, payload.marchId);
            beforeCommit(() => {
                throw new Error("before the commit");
            });
        });

        await expect(act(publishing("lost"))).rejects.toThrow("before the commit");

        expect(await accountNames()).toEqual([]);
        expect(await actionKeyCount()).toBe(0);
    });

    it("may ask for more before-commit work and for after-commit work", async () => {
        const { bus, act } = startServer();
        const calls: Array<string> = [];
        bus.listen("march.dispatched", (_event, { beforeCommit, afterCommit }) =>
            beforeCommit(() => {
                calls.push("first");
                beforeCommit(() => void calls.push("asked meanwhile"));
                afterCommit(() => void calls.push("after the commit"));
            })
        );

        await act(publishing("march"));
        await bus.idle();

        expect(calls).toEqual(["first", "asked meanwhile", "after the commit"]);
    });

    it("can't be asked for once the transaction is done", async () => {
        const { bus, act } = startServer();
        let later: ((work: () => void) => void) | undefined;
        bus.listen("march.dispatched", (_event, { beforeCommit }) => void (later = beforeCommit));

        await act(publishing("march"));

        expect(() => later?.(() => {})).toThrow("while the listener runs");
    });
});

describe("a unit of work that runs again", () => {
    it("delivers each event of the try that commits, once", async () => {
        const { bus, act } = startServer();
        const listener = vi.fn();
        bus.listen("march.dispatched", listener);
        let tries = 0;

        await act(async (repositories) => {
            tries += 1;
            await publishing(`try ${tries}`)(repositories);
            if (tries === 1) {
                throw new RetryWork();
            }
            return "done";
        });

        expect(listener.mock.calls.map(([event]) => event.payload.marchId)).toEqual(["try 2"]);
    });

    it("drops the writes and the after-commit work of a try whose listener retried", async () => {
        const { bus, act } = startServer();
        const afterCommit = vi.fn();
        let tries = 0;
        bus.listen("march.dispatched", async ({ payload }, context) => {
            tries += 1;
            await writeAccount(context.repositories, `${payload.marchId} ${tries}`);
            context.afterCommit(() => afterCommit(tries));
            if (tries === 1) {
                throw new RetryWork();
            }
        });

        await act(publishing("march"));
        await bus.idle();

        expect(await accountNames()).toEqual(["march 2"]);
        expect(afterCommit.mock.calls).toEqual([[2]]);
    });
});

describe("before-commit work of a try that runs again", () => {
    it("is dropped with its writes, and that of the try that commits runs once", async () => {
        const { bus, act } = startServer();
        const calls: Array<string> = [];
        let tries = 0;
        bus.listen("march.dispatched", ({ payload }, { repositories, beforeCommit }) => {
            tries += 1;
            const name = `${payload.marchId} ${tries}`;
            beforeCommit(async () => {
                calls.push(name);
                await writeAccount(repositories, name);
                if (tries === 1) {
                    throw new RetryWork();
                }
            });
        });

        await act(publishing("march"));

        expect(calls).toEqual(["march 1", "march 2"]);
        expect(await accountNames()).toEqual(["march 2"]);
    });
});

describe("after-commit work", () => {
    it("runs once, after the commit, and the player doesn't wait for it", async () => {
        const { bus, act } = startServer();
        const release = gate();
        const seen: Array<Array<string>> = [];
        bus.listen("march.dispatched", async ({ payload }, { repositories, afterCommit }) => {
            await writeAccount(repositories, payload.marchId);
            afterCommit(async () => {
                await release.opened;
                seen.push(await accountNames());
            });
        });

        expect(await act(publishing("committed"))).toBe("done");
        expect(seen).toEqual([]);
        release.open();
        await bus.idle();

        expect(seen).toEqual([["committed"]]);
    });

    it("may fail without failing the action or other after-commit work", async () => {
        const { bus, act, failures } = startServer();
        const ran: Array<string> = [];
        bus.listen("march.dispatched", (_event, { afterCommit }) => {
            afterCommit(() => {
                throw new Error("at once");
            });
            afterCommit(async () => {
                await Promise.resolve();
                throw new Error("later");
            });
            afterCommit(() => void ran.push("third"));
        });
        bus.listen("march.dispatched", (_event, { afterCommit }) =>
            afterCommit(() => void ran.push("other listener"))
        );

        expect(await act(publishing("march"))).toBe("done");
        await bus.idle();

        expect(ran).toEqual(["third", "other listener"]);
        expect(failures).toEqual([
            { error: new Error("at once"), type: "march.dispatched" },
            { error: new Error("later"), type: "march.dispatched" },
        ]);
    });

    it("that hangs holds no connection", async () => {
        const { bus, act } = startServer({}, 1);
        const release = gate();
        bus.listen("march.dispatched", (_event, { afterCommit }) =>
            afterCommit(() => release.opened)
        );
        let idle = false;

        expect(await act(publishing("first"))).toBe("done");
        const waiting = bus.idle().then(() => (idle = true));
        expect(
            await act(async (repositories) => (await writeAccount(repositories, "next"), "next"))
        ).toBe("next");
        await new Promise((resolve) => setImmediate(resolve));
        expect(idle).toBe(false);

        release.open();
        await waiting;
        expect(await accountNames()).toEqual(["next"]);
    });

    it("can't be asked for once the listener has returned", async () => {
        const { bus, act } = startServer();
        let later: ((work: () => void) => void) | undefined;
        bus.listen("march.dispatched", (_event, { afterCommit }) => void (later = afterCommit));

        await act(publishing("march"));

        expect(() => later?.(() => {})).toThrow("while the listener runs");
    });
});

/** A server whose listener writes `name` and asks for after-commit work, which it counts. */
function listening(name: string, limits: Partial<DatabaseLimits> = {}) {
    const server = startServer(limits);
    const afterCommit = vi.fn();
    server.bus.listen("march.dispatched", async (_event, context) => {
        context.afterCommit(afterCommit);
        await writeAccount(context.repositories, name);
    });

    return { ...server, afterCommit };
}

describe("after-commit work never runs when the transaction doesn't commit", () => {
    it("because a listener after it throws", async () => {
        const { bus, act, afterCommit } = listening("lost");
        bus.listen("march.dispatched", () => {
            throw new Error("the listener fails");
        });

        await expect(act(publishing("march"))).rejects.toThrow("the listener fails");
        await bus.idle();

        expect(afterCommit).not.toHaveBeenCalled();
    });

    it("because the transaction hit its time limit", async () => {
        await slowDownAccounts(database);
        const { bus, act, afterCommit } = listening("sleep 60", { transactionMs: 1000 });

        await expect(act(publishing("march"))).rejects.toMatchObject({ code: "SERVER_BUSY" });
        await bus.idle();

        expect(afterCommit).not.toHaveBeenCalled();
        expect(await accountNames()).toEqual([]);
    });

    it("because the connection was lost in the commit, which may have gone through", async () => {
        await slowDownAccounts(database);
        const { bus, act, afterCommit } = listening("commit 60");

        // Before the session ends: it may fail before the test goes on.
        const lost = expect(act(publishing("march"))).rejects.toThrow();
        await expectSessions(database, "wait_event = 'PgSleep'", 1);
        await terminateSessions(database, "wait_event = 'PgSleep'");

        await lost;
        await bus.idle();
        expect(afterCommit).not.toHaveBeenCalled();
    });

    it("because a failed query made the commit a rollback", async () => {
        const { bus, act, afterCommit } = listening("lost");
        bus.listen("march.dispatched", async (_event, { repositories }) => {
            await run(repositories, "select 1 / 0").catch(() => null);
        });

        await expect(act(publishing("march"))).rejects.toThrow("its commit rolled it back");
        await bus.idle();

        expect(afterCommit).not.toHaveBeenCalled();
        expect(await accountNames()).toEqual([]);
    });
});

describe("a repeated action", () => {
    it("publishes nothing and runs no after-commit work", async () => {
        const { bus, act, repeats } = startServer();
        const listener = vi.fn((_event, { afterCommit }) => afterCommit(afterCommitWork));
        const afterCommitWork = vi.fn();
        bus.listen("march.dispatched", listener);
        const key = randomUUID();

        expect(await act(publishing("march"), key)).toBe("done");
        expect(await act(publishing("march"), key)).toBe("repeat");
        await bus.idle();

        expect(repeats()).toBe(1);
        expect(listener).toHaveBeenCalledTimes(1);
        expect(afterCommitWork).toHaveBeenCalledTimes(1);
    });

    it("on another server at the same time publishes nothing there", async () => {
        const first = startServer();
        const second = startServer();
        const inTransaction = gate();
        const release = gate();
        const delivered: Array<string> = [];
        const afterCommit: Array<string> = [];
        for (const [name, { bus }] of [
            ["first", first],
            ["second", second],
        ] as const) {
            bus.listen("march.dispatched", async (_event, context) => {
                delivered.push(name);
                context.afterCommit(() => void afterCommit.push(name));
                inTransaction.open();
                await release.opened;
            });
        }
        const key = randomUUID();

        const original = first.act(publishing("march"), key);
        await inTransaction.opened;
        const copy = second.act(publishing("march"), key);
        await expectSessions(database, "wait_event_type = 'Lock'", 1);
        release.open();

        expect(await original).toBe("done");
        expect(await copy).toBe("repeat");
        await Promise.all([first.bus.idle(), second.bus.idle()]);
        expect(delivered).toEqual(["first"]);
        expect(afterCommit).toEqual(["first"]);
    });
});

it("idle waits for the after-commit work in progress", async () => {
    const { bus, act } = startServer();
    const release = gate();
    bus.listen("march.dispatched", (_event, { afterCommit }) => afterCommit(() => release.opened));
    await act(publishing("march"));
    let idle = false;

    const waiting = bus.idle().then(() => (idle = true));
    await new Promise((resolve) => setImmediate(resolve));
    expect(idle).toBe(false);
    release.open();

    await waiting;
    expect(idle).toBe(true);
});

it("a server that closes lets the after-commit work in progress finish first", async () => {
    const bus = new DomainEventBus(() => {});
    const release = gate();
    const idle = vi.spyOn(bus, "idle").mockReturnValue(release.opened);
    const app = await createApp({
        databaseUrl,
        contentPackDir,
        authSecret: "test",
        domainEvents: bus,
    });
    let closed = false;

    const closing = app.close().then(() => (closed = true));
    await expect.poll(() => idle.mock.calls.length, WAIT).toBe(1);
    expect(closed).toBe(false);
    release.open();

    await closing;
    expect(closed).toBe(true);
});
