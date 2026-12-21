import * as nodeCrypto from "node:crypto";
import { fileURLToPath } from "node:url";

import { buildApi } from "@4x-engine/api";
import {
    createServices,
    DomainEventBus,
    type BaseView,
    type Services,
} from "@4x-engine/application";
import { foundBase, type Base, type UnitOfWork } from "@4x-engine/core";
import {
    connect,
    openFirstWorld,
    PgUnitOfWork,
    runMigrations,
    schema,
} from "@4x-engine/persistence";
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from "@testcontainers/postgresql";
import type { FastifyInstance } from "fastify";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";

import { loadContentPack } from "../src/app.js";
import { createAccount } from "./accounts.js";
import { unbootedPack } from "./content-packs.js";
import { fixedRandom, type FixedRandom } from "./fixed-random.js";
import { TEST_AUTH, withActionKeys, TEST_API } from "./test-app.js";
import { WAIT } from "./test-database.js";

vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 });

vi.mock("node:crypto", async (importOriginal) => {
    const original = await importOriginal<typeof nodeCrypto>();
    return { ...original, randomUUID: vi.fn(original.randomUUID) };
});

const fixture = loadContentPack(
    fileURLToPath(new URL("../../../content/fixture", import.meta.url))
);
/** The fixture pack on a map with room for more than 1000 bases. */
const pack = { ...fixture, map: { ...fixture.map, width: 80, height: 80 } };
const clock = { now: () => new Date("2026-01-01T00:00:00Z") };
/** A pack that loads: from the 1000th base wanting one name, no number is left. */
const FOUR_DIGITS = [/\d{4}/iu];
/** Loading refuses a pack that bans every clash number; the letters follow the wanted name. */
const NO_DIGITS = [/ \d/iu];
/** The fallback name every base that `found` founds wants: its id starts with the same letters. */
const NAME = "Base-abcdefab";
/** `NAME` with `suffix`, cut as founding cuts it to fit `nameMaxLength` 16. */
const suffixed = (suffix: string) => `${NAME.slice(0, 16 - suffix.length)}${suffix}`;
const byText = (left: string, right: string) => left.localeCompare(right);

type Server = { app: FastifyInstance; services: Services };

let container: StartedPostgreSqlContainer | undefined;
/** Two servers' connections to one database. */
let databases: Array<ReturnType<typeof connect>> = [];
/** A connection of its own for watching the database while the servers' pools are busy. */
let observer: ReturnType<typeof connect> | undefined;
let servers: Array<Server> = [];
let beforeInsert: (base: Base) => Promise<void>;
/** Transactions the servers have run. */
let transactionCount = 0;

beforeAll(async () => {
    container = await new PostgreSqlContainer("postgres:17-alpine").start();
    databases = [connect(container.getConnectionUri()), connect(container.getConnectionUri())];
    observer = connect(container.getConnectionUri(), { poolSize: 1 });
    await runMigrations(databases[0].db);
    await openFirstWorld(databases[0].db, clock.now());
});

beforeEach(async () => {
    // Truncated, not deleted: after the test with 100 000 bases, a delete checks every row
    // against each table that refers to bases, which took over two minutes on GitHub's runner.
    await databases[0].db.execute("truncate base_profile_history, bases, accounts cascade");
    vi.mocked(nodeCrypto.randomUUID).mockReset();
    beforeInsert = async () => {};
    transactionCount = 0;
});

afterEach(async () => {
    await Promise.all(servers.map(({ app }) => app.close()));
    servers = [];
});

afterAll(async () => {
    await Promise.all(
        [...databases, ...(observer ? [observer] : [])].map((database) => database.close())
    );
    await container?.stop();
});

/** A server on connection `connection`, whose inserts of bases wait for `beforeInsert`. */
function serve(
    bannedNamePatterns: Array<RegExp>,
    random: FixedRandom,
    connection = 0
): FastifyInstance {
    const transactions = new PgUnitOfWork(databases[connection].db);
    const unitOfWork: UnitOfWork = {
        run: (work) =>
            transactions.run((repositories) => {
                transactionCount += 1;
                const insert = repositories.bases.insert.bind(repositories.bases);
                repositories.bases.insert = async (base) => {
                    await beforeInsert(base);
                    await insert(base);
                };
                return work(repositories);
            }),
        runWithoutWorkLock: (work) => transactions.runWithoutWorkLock(work),
        runLong: (work) => transactions.runLong(work),
        runAlone: (work) => transactions.runAlone(work),
        tryAlone: (work) => transactions.tryAlone(work),
    };
    const services = createServices({
        pack: { ...pack, profile: { ...pack.profile, bannedNamePatterns } },
        packIdentity: unbootedPack,
        clock,
        random,
        unitOfWork,
        domainEvents: new DomainEventBus(() => {}),
        auth: TEST_AUTH,
    });
    const app = withActionKeys(buildApi(services, TEST_API));
    servers.push({ app, services });
    return app;
}

/** Commits bases with `names` in the newest world, or `worldId`, each of its own account. */
async function takeNames(names: ReadonlyArray<string>, worldId?: string): Promise<Array<Base>> {
    return new PgUnitOfWork(databases[0].db).run(async ({ accounts, bases, worlds }) => {
        const homeWorldId = worldId ?? (await worlds.getNewest()).id;
        const occupied = await bases.positions(homeWorldId);
        const taken: Array<Base> = [];
        for (const name of names) {
            const id = crypto.randomUUID();
            const accountId = crypto.randomUUID();
            await accounts.create({ id: accountId, createdAt: clock.now() });
            const base = foundBase(
                pack,
                { id, accountId, homeWorldId, name },
                clock.now(),
                occupied
            );
            occupied.push(base.position);
            await bases.insert(base);
            taken.push(base);
        }
        return taken;
    });
}

/** Commits a rival base on the block `base` picked. */
async function takeBlock(base: Base): Promise<void> {
    await new PgUnitOfWork(databases[0].db).run(async ({ accounts, bases }) => {
        const id = crypto.randomUUID();
        const accountId = crypto.randomUUID();
        const name = `rival-${id}`;
        await accounts.create({ id: accountId, createdAt: clock.now() });
        await bases.insert({ ...base, id, accountId, profile: { ...base.profile, name } });
    });
}

let foundings = 0;

/**
 * Founds a base of a new account, or of the account of `headers`. Its id starts with `prefix`.
 * The base gets the next id that `randomUUID` gives, so no account may be created meanwhile:
 * create them first when foundings run at once.
 */
async function found(
    app: FastifyInstance,
    headers?: { authorization: string },
    prefix = "abcdefab"
) {
    headers ??= (await createAccount(app)).headers;
    foundings += 1;
    const id = `${prefix}-0000-4000-8000-${String(foundings).padStart(12, "0")}`;
    vi.mocked(nodeCrypto.randomUUID).mockReturnValueOnce(id);
    return app.inject({ method: "POST", url: "/bases", headers });
}

/** Founds a base wanting `NAME`, counting only the transactions for founding. */
async function foundCounted(app: FastifyInstance) {
    const { headers } = await createAccount(app);
    const before = transactionCount;
    const response = await found(app, headers);
    return { response, transactions: transactionCount - before };
}

/** Connections of the test's database that wait for a lock. */
async function lockWaiters(): Promise<number> {
    const {
        rows: [row],
    } = await observer!.db.execute<{ count: number }>(`
        select count(*)::int as count from pg_stat_activity
        where datname = current_database() and wait_event_type = 'Lock'
    `);
    return row.count;
}

/** The fallback name and the first 998 suffixes, cut as they would be on founding. */
const TAKEN_TO_999 = [
    NAME,
    ...Array.from({ length: 998 }, (_, index) => suffixed(` ${index + 2}`)),
];

/** The name of the base a founding answered with. */
async function nameOf(response: Awaited<ReturnType<typeof found>>): Promise<string> {
    const { id } = response.json<BaseView>();
    const transactions = new PgUnitOfWork(databases[0].db);
    const founded = await transactions.run(({ bases }) => bases.findProfile(id));
    return founded!.profile.name;
}

function attemptedNames(): Array<string> {
    const names: Array<string> = [];
    beforeInsert = async (base) => {
        names.push(base.profile.name);
    };
    return names;
}

it("founds the 1000th and 1001st base wanting one name with letters when \\d{4} bans the rest", async () => {
    await takeNames(TAKEN_TO_999);
    const random = fixedRandom([0, 1, 2, 3, 4, 5, 6, 7]);
    const app = serve(FOUR_DIGITS, random);
    const attempts = attemptedNames();

    const first = await found(app);
    const second = await found(app);

    expect([first.statusCode, second.statusCode]).toEqual([201, 201]);
    expect(await nameOf(first)).toBe(suffixed(" bcdf"));
    expect(await nameOf(second)).toBe(suffixed(" ghjk"));
    // Each finds the 999 numbers taken without trying them, then tries the letters once.
    expect(attempts).toEqual([suffixed(" bcdf"), suffixed(" ghjk")]);
    expect(random.asked).toBe(8);
});

it.each([
    ["without a ban", [], suffixed(" 1000")],
    ["with \\d{4}", FOUR_DIGITS, suffixed(" bcdf")],
])("founds the 1000th base wanting one name in one transaction %s", async (_, banned, name) => {
    await takeNames(TAKEN_TO_999);
    const app = serve(banned, fixedRandom([0, 1, 2, 3]));
    const attempts = attemptedNames();

    const { response, transactions } = await foundCounted(app);

    expect(response.statusCode).toBe(201);
    expect(await nameOf(response)).toBe(name);
    expect(attempts).toEqual([name]);
    expect(transactions).toBe(1);
});

it("finds the taken numbers of a cut name as the name index compares them, in its world only", async () => {
    const firstWorld = await new PgUnitOfWork(databases[0].db).run(async ({ worlds }) => {
        const newest = await worlds.getNewest();
        await worlds.insert({
            id: crypto.randomUUID(),
            number: newest.number + 1,
            name: `World ${newest.number + 1}`,
            openedAt: clock.now(),
        });
        return newest;
    });
    // From 100 on, the 16-character limit keeps only 12 characters of the fallback name.
    await takeNames([
        NAME,
        ...Array.from({ length: 98 }, (_, index) => suffixed(` ${index + 2}`)),
        ` ${suffixed(" 100").toUpperCase()} `,
    ]);
    await takeNames([suffixed(" 101")], firstWorld.id);
    const app = serve([], fixedRandom([]));
    const attempts = attemptedNames();

    const { response, transactions } = await foundCounted(app);

    expect(response.statusCode).toBe(201);
    expect(await nameOf(response)).toBe(suffixed(" 101"));
    expect(attempts).toEqual([suffixed(" 101")]);
    expect(transactions).toBe(1);
});

it("founds 20 bases wanting one name at once on two servers in one transaction each", async () => {
    await takeNames([NAME]);
    const apps = [serve([], fixedRandom([]), 0), serve([], fixedRandom([]), 1)];
    const serverOf = (index: number) => apps[index % apps.length];
    const accounts = await Promise.all(
        Array.from({ length: 20 }, (_, index) => createAccount(serverOf(index)))
    );
    const before = transactionCount;
    const attempts: Array<string> = [];
    const held: Array<() => void> = [];
    beforeInsert = (base) => {
        attempts.push(base.profile.name);
        return new Promise((resolve) => held.push(resolve));
    };
    let finished = 0;

    const responses = Promise.all(
        accounts.map(({ headers }, index) =>
            found(serverOf(index), headers).finally(() => {
                finished += 1;
            })
        )
    );
    // The inserts go on only when every founding waits: at its insert, or for a lock. So all
    // that can pick a name before one commits do, and pick the same one if they can.
    for (;;) {
        await expect
            .poll(
                async () =>
                    finished === accounts.length ||
                    (held.length > 0 &&
                        held.length + (await lockWaiters()) + finished === accounts.length),
                WAIT
            )
            .toBe(true);
        if (finished === accounts.length) {
            break;
        }
        for (const release of held.splice(0)) {
            release();
        }
    }

    expect((await responses).map(({ statusCode }) => statusCode)).toEqual(accounts.map(() => 201));
    const expected = Array.from({ length: 20 }, (_, index) => suffixed(` ${index + 2}`));
    expect(attempts).toEqual(expected);
    expect(transactionCount - before).toBe(20);
});

it.each([
    ["a whole-name pattern", /^\w{1,2}$/iu, suffixed(" bbbb")],
    ["runs of four consonants", /[b-df-hj-np-tv-z]{4}/iu, suffixed(" bbb")],
    ["all consonants after a space but x and z", / .*[b-df-hj-np-tvw]/iu, suffixed(" xxxx")],
])("founds with letters a pack allows when it bans %s", async (_, pattern, name) => {
    await takeNames([NAME]);
    const app = serve([...NO_DIGITS, pattern], fixedRandom(Array.from({ length: 100 }, () => 0)));

    const response = await found(app);

    expect(response.statusCode).toBe(201);
    expect(await nameOf(response)).toBe(name);
});

it("gives two servers founding at once with the same letters different names", async () => {
    await takeNames([NAME]);
    // Both servers draw `bbbb` first; the one that founds second draws again, with 5 letters.
    const randoms = [
        fixedRandom([0, 0, 0, 0, 1, 1, 1, 1, 1]),
        fixedRandom([0, 0, 0, 0, 1, 1, 1, 1, 1]),
    ];
    const apps = [serve(NO_DIGITS, randoms[0], 0), serve(NO_DIGITS, randoms[1], 1)];
    const attempts: Array<string> = [];
    beforeInsert = async (base) => {
        attempts.push(base.profile.name);
        if (attempts.length === 1) {
            // The other founding waits for the name's lock meanwhile, and picks after this one.
            await expect.poll(lockWaiters, WAIT).toBe(1);
        }
    };

    const accounts = await Promise.all(apps.map((app) => createAccount(app)));
    const responses = await Promise.all(
        apps.map((app, index) => found(app, accounts[index].headers))
    );

    expect(responses.map(({ statusCode }) => statusCode)).toEqual([201, 201]);
    const names = await Promise.all(responses.map(nameOf));
    expect(names.toSorted(byText)).toEqual(
        [suffixed(" bbbb"), suffixed(" ccccc")].toSorted(byText)
    );
    expect(attempts).toEqual([suffixed(" bbbb"), suffixed(" ccccc")]);
    expect(randoms.map(({ asked }) => asked).toSorted((left, right) => left - right)).toEqual([
        4, 9,
    ]);
});

it("draws again when the index refuses letters that another wanted name was cut to", async () => {
    // Their locks differ, so neither founding waits for the other, and both draw `bbbb` first.
    const prefixes = ["abcdefab", "abcdefac"];
    await takeNames(prefixes.map((prefix) => `Base-${prefix}`));
    const randoms = prefixes.map(() => fixedRandom([0, 0, 0, 0, 1, 1, 1, 1, 1]));
    const apps = randoms.map((random, index) => serve(NO_DIGITS, random, index));
    const attempts: Array<string> = [];
    beforeInsert = async (base) => {
        attempts.push(base.profile.name);
        // Neither inserts before both have picked their name.
        await expect.poll(() => attempts.length, WAIT).toBeGreaterThanOrEqual(prefixes.length);
    };

    const accounts = await Promise.all(apps.map((app) => createAccount(app)));
    const responses = await Promise.all(
        apps.map((app, index) => found(app, accounts[index].headers, prefixes[index]))
    );

    expect(responses.map(({ statusCode }) => statusCode)).toEqual([201, 201]);
    const names = await Promise.all(responses.map(nameOf));
    expect(names.toSorted(byText)).toEqual(
        [suffixed(" bbbb"), suffixed(" ccccc")].toSorted(byText)
    );
    expect(attempts).toEqual([suffixed(" bbbb"), suffixed(" bbbb"), suffixed(" ccccc")]);
    expect(randoms.map(({ asked }) => asked).toSorted((left, right) => left - right)).toEqual([
        4, 9,
    ]);
});

it("keeps the letters across a lost block, drawing them once", async () => {
    await takeNames([NAME]);
    const app = serve(NO_DIGITS, fixedRandom([0, 0, 0, 0]));
    const attempts: Array<string> = [];
    beforeInsert = async (base) => {
        attempts.push(base.profile.name);
        if (attempts.length === 1) {
            // Another base takes the block this try picked, so the founding tries again.
            await takeBlock(base);
        }
    };

    const response = await found(app);

    expect(response.statusCode).toBe(201);
    expect(attempts).toEqual([suffixed(" bbbb"), suffixed(" bbbb")]);
});

it("resets a base to its fallback name with letters when the numbers have run out", async () => {
    const app = serve(NO_DIGITS, fixedRandom([0, 1, 2, 3]));
    const founded = await found(app);
    const { id } = founded.json<BaseView>();
    const fallback = `Base-${id.slice(0, 8)}`;
    // Another name in its place, so that its fallback name can be taken.
    await new PgUnitOfWork(databases[0].db).run(async ({ bases }) => {
        const base = (await bases.findByIdForUpdate(id))!;
        await bases.update({ ...base, profile: { ...base.profile, name: "Player" } });
    });
    await takeNames([fallback]);

    const view = await servers[0].services.profiles.resetProfile(id);

    // `nameMaxLength` 16 leaves 11 characters of the fallback name before the letters.
    expect(view.name).toBe(`${fallback.slice(0, 11)} bcdf`);
});

it("looks up taken names on the name index among 100 000 bases", async () => {
    const [template] = await takeNames(["Template"]);
    const { db } = databases[0];
    // Copies of the template with accounts, ids, names and tiles of their own; `Player 1` to
    // `Player 999` among them.
    await db.execute(`
        create temporary table copies as
        select gen_random_uuid() as account_id, gen_random_uuid() as base_id, number
        from generate_series(1, 100000) as number
    `);
    await copyRows(db, "accounts", template.accountId, { id: "copies.account_id" });
    await copyRows(db, "bases", template.id, {
        id: "copies.base_id",
        account_id: "copies.account_id",
        name: "case when copies.number < 1000 then 'Player ' || copies.number else 'Name ' || copies.number end",
        x: "-copies.number",
        y: "-copies.number",
    });
    await db.execute("drop table copies");
    await db.execute("analyze bases");
    // As many as one lookup asks about, the first 100 of them taken.
    const names = Array.from({ length: 256 }, (_, index) => `Player ${index + 900}`);
    const lookup = { homeWorldId: template.homeWorldId, names, exceptBaseId: template.id };

    const { taken, plan } = await new PgUnitOfWork(db).run(async ({ bases }) => {
        const lookedUp = await bases.takenNames(lookup);
        // The same query again, caught on its way to the database, to explain it.
        if (!hasExecutor(bases)) {
            throw new Error("the repository has no executor");
        }
        const execute = bases.db.execute;
        let query: unknown;
        bases.db.execute = (asked) => {
            query = asked;
            return { rows: [] };
        };
        await bases.takenNames(lookup);
        bases.db.execute = execute;
        if (query === undefined) {
            throw new Error("the lookup sent no query");
        }
        const { sql, params } = db.dialect.sqlToQuery(query);
        const explained = await db.$client.query<{ "QUERY PLAN": Array<{ Plan: PlanNode }> }>(
            `explain (analyze, format json) ${sql}`,
            params
        );
        return { taken: lookedUp, plan: explained.rows[0]["QUERY PLAN"][0].Plan };
    });

    expect(taken).toEqual(new Set(names.slice(0, 100)));
    const scans = planNodes(plan).filter((node) => node["Relation Name"] === "bases");
    expect(scans.map((node) => node["Index Name"])).toEqual([schema.BASE_NAME_INDEX]);
});

/** Whether `repository` keeps its executor in `db`, as the Postgres repositories do. */
function hasExecutor(
    repository: object
): repository is { db: { execute: (query: unknown) => unknown } } {
    return "db" in repository;
}

/** Copies the row `id` of `table` once for each row of `copies`, with `changes` as columns. */
async function copyRows(
    db: (typeof databases)[number]["db"],
    table: string,
    id: string,
    changes: Record<string, string>
) {
    const { rows } = await db.execute<{ column_name: string }>(`
        select column_name from information_schema.columns
        where table_schema = current_schema() and table_name = '${table}'
        order by ordinal_position
    `);
    const columns = rows.map((row) => `"${row.column_name}"`);
    const values = rows.map((row) => changes[row.column_name] ?? `source."${row.column_name}"`);
    await db.execute(`
        insert into ${table} (${columns.join(", ")})
        select ${values.join(", ")} from ${table} as source, copies where source.id = '${id}'
    `);
}

type PlanNode = {
    "Node Type": string;
    "Relation Name"?: string;
    "Index Name"?: string;
    Plans?: Array<PlanNode>;
};

function planNodes(node: PlanNode): Array<PlanNode> {
    return [node, ...(node.Plans ?? []).flatMap(planNodes)];
}

it("resets a base to the fallback name it already has, which only it has", async () => {
    const app = serve([], fixedRandom([]));
    const founded = await found(app);
    const { id } = founded.json<BaseView>();
    const fallback = `Base-${id.slice(0, 8)}`;
    await servers[0].services.profiles.resetProfile(id);
    const before = transactionCount;

    const view = await servers[0].services.profiles.resetProfile(id);

    expect(view.name).toBe(fallback);
    expect(transactionCount - before).toBe(1);
});

it("fails with CONFLICT when the pack allows no letters either, after a limited number of tries", async () => {
    await takeNames([NAME]);
    const random = fixedRandom(Array.from({ length: 1000 }, () => 0));
    const app = serve([...NO_DIGITS, / \p{L}+$/iu], random);
    const attempts = attemptedNames();

    const response = await found(app);

    expect(response.statusCode).toBe(409);
    expect(response.json()).toEqual({
        error: "CONFLICT",
        message: "no free name left for this base",
    });
    // The fallback name is taken, so no name is tried.
    expect(attempts).toEqual([]);
    // No consonant passes in the first place, so nothing is drawn.
    expect(random.asked).toBe(0);
});
