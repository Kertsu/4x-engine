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
import { TEST_AUTH, withActionKeys } from "./test-app.js";

vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 });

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

type Server = { app: FastifyInstance; services: Services };

let container: StartedPostgreSqlContainer | undefined;
/** Two servers' connections to one database. */
let databases: Array<ReturnType<typeof connect>> = [];
let servers: Array<Server> = [];
let beforeInsert: (base: Base) => Promise<void>;

beforeAll(async () => {
    container = await new PostgreSqlContainer("postgres:17-alpine").start();
    databases = [connect(container.getConnectionUri()), connect(container.getConnectionUri())];
    await runMigrations(databases[0].db);
    await openFirstWorld(databases[0].db, clock.now());
});

beforeEach(async () => {
    await databases[0].db.delete(schema.baseProfileHistory);
    await databases[0].db.delete(schema.bases);
    await databases[0].db.delete(schema.accounts);
    beforeInsert = async () => {};
});

afterEach(async () => {
    await Promise.all(servers.map(({ app }) => app.close()));
    servers = [];
});

afterAll(async () => {
    await Promise.all(databases.map((database) => database.close()));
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
    const app = withActionKeys(buildApi(services));
    servers.push({ app, services });
    return app;
}

/** Commits bases with `names`, each of its own account. */
async function takeNames(names: ReadonlyArray<string>): Promise<Array<Base>> {
    return new PgUnitOfWork(databases[0].db).run(async ({ accounts, bases, worlds }) => {
        const homeWorldId = (await worlds.getNewest()).id;
        const occupied = await bases.positions(homeWorldId);
        const taken: Array<Base> = [];
        for (const name of names) {
            const id = crypto.randomUUID();
            const accountId = crypto.randomUUID();
            await accounts.create({ id: accountId, name, createdAt: clock.now() });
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
        await accounts.create({ id: accountId, name, createdAt: clock.now() });
        await bases.insert({ ...base, id, accountId, profile: { ...base.profile, name } });
    });
}

async function found(app: FastifyInstance, name: string) {
    const { headers } = await createAccount(app, name);
    return app.inject({ method: "POST", url: "/bases", headers });
}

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
    await takeNames([
        "Player",
        ...Array.from({ length: 998 }, (_, index) => `Player ${index + 2}`),
    ]);
    const random = fixedRandom([0, 1, 2, 3, 4, 5, 6, 7]);
    const app = serve(FOUR_DIGITS, random);
    const attempts = attemptedNames();

    const first = await found(app, "Player");
    const second = await found(app, "Player");

    expect([first.statusCode, second.statusCode]).toEqual([201, 201]);
    expect(await nameOf(first)).toBe("Player bcdf");
    expect(await nameOf(second)).toBe("Player ghjk");
    // Each walks the 999 taken numbers once, one try each, then takes the letters once.
    expect(attempts).toHaveLength(2000);
    expect(attempts.filter((name) => !/ \d+$/u.test(name) && name !== "Player")).toEqual([
        "Player bcdf",
        "Player ghjk",
    ]);
    expect(random.asked).toBe(8);
});

it.each([
    ["a whole-name pattern", /^\w{1,2}$/iu, "Player bbbb"],
    ["runs of four consonants", /[b-df-hj-np-tv-z]{4}/iu, "Player bbb"],
    ["all consonants after a space but x and z", / .*[b-df-hj-np-tvw]/iu, "Player xxxx"],
])("founds with letters a pack allows when it bans %s", async (_, pattern, name) => {
    await takeNames(["Player"]);
    const app = serve([...NO_DIGITS, pattern], fixedRandom(Array.from({ length: 100 }, () => 0)));

    const response = await found(app, "Player");

    expect(response.statusCode).toBe(201);
    expect(await nameOf(response)).toBe(name);
});

it("gives two servers founding at once with the same letters different names", async () => {
    await takeNames(["Player"]);
    // Both servers draw `bbbb` first; the one that commits second draws again, with 5 letters.
    const randoms = [
        fixedRandom([0, 0, 0, 0, 1, 1, 1, 1, 1]),
        fixedRandom([0, 0, 0, 0, 1, 1, 1, 1, 1]),
    ];
    const apps = [serve(NO_DIGITS, randoms[0], 0), serve(NO_DIGITS, randoms[1], 1)];
    const attempts: Array<string> = [];
    const bothHoldLetters = Promise.withResolvers<void>();
    beforeInsert = async (base) => {
        attempts.push(base.profile.name);
        if (attempts.filter((name) => name === "Player bbbb").length === 2) {
            bothHoldLetters.resolve();
        }
        if (base.profile.name === "Player bbbb") {
            await bothHoldLetters.promise;
        }
    };

    const responses = await Promise.all(apps.map((app) => found(app, "Player")));

    expect(responses.map(({ statusCode }) => statusCode)).toEqual([201, 201]);
    const names = await Promise.all(responses.map(nameOf));
    expect(names.toSorted((left, right) => left.localeCompare(right))).toEqual([
        "Player bbbb",
        "Player ccccc",
    ]);
    expect(attempts.toSorted((left, right) => left.localeCompare(right))).toEqual([
        "Player",
        "Player",
        "Player bbbb",
        "Player bbbb",
        "Player ccccc",
    ]);
    expect(randoms.map(({ asked }) => asked).toSorted((left, right) => left - right)).toEqual([
        4, 9,
    ]);
});

it("keeps the letters across a lost block, drawing them once", async () => {
    await takeNames(["Player"]);
    const app = serve(NO_DIGITS, fixedRandom([0, 0, 0, 0]));
    const attempts: Array<string> = [];
    beforeInsert = async (base) => {
        attempts.push(base.profile.name);
        if (attempts.length === 2) {
            // Another base takes the block this try picked, so the founding tries again.
            await takeBlock(base);
        }
    };

    const response = await found(app, "Player");

    expect(response.statusCode).toBe(201);
    expect(attempts).toEqual(["Player", "Player bbbb", "Player bbbb"]);
});

it("resets a base to its fallback name with letters when the numbers have run out", async () => {
    const app = serve(NO_DIGITS, fixedRandom([0, 1, 2, 3]));
    const founded = await found(app, "Player");
    const { id } = founded.json<BaseView>();
    const fallback = `Base-${id.slice(0, 8)}`;
    await takeNames([fallback]);

    const view = await servers[0].services.profiles.resetProfile(id);

    // `nameMaxLength` 16 leaves 11 characters of the fallback name before the letters.
    expect(view.name).toBe(`${fallback.slice(0, 11)} bcdf`);
});

it("fails with CONFLICT when the pack allows no letters either, after a limited number of tries", async () => {
    await takeNames(["Player"]);
    const random = fixedRandom(Array.from({ length: 1000 }, () => 0));
    const app = serve([...NO_DIGITS, / \p{L}+$/iu], random);
    const attempts = attemptedNames();

    const response = await found(app, "Player");

    expect(response.statusCode).toBe(409);
    expect(response.json()).toEqual({
        error: "CONFLICT",
        message: "no free name left for this base",
    });
    expect(attempts).toEqual(["Player"]);
    // No consonant passes in the first place, so nothing is drawn.
    expect(random.asked).toBe(0);
});
