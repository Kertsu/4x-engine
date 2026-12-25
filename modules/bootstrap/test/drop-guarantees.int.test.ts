import { readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { buildApi } from "@4x-engine/api";
import { createServices, DomainEventBus } from "@4x-engine/application";
import { RetryWork, type ActionKeyRepository, type NotingUnitOfWork } from "@4x-engine/core";
import { PgUnitOfWork, type Connection } from "@4x-engine/persistence";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";

import { loadContentPack, type AppConfig } from "../src/app.js";
import { createAccount } from "./accounts.js";
import { copyFixturePack, unbootedPack } from "./content-packs.js";
import { fixedRandom } from "./fixed-random.js";
import { createApp, TEST_AUTH, withActionKeys, TEST_API } from "./test-app.js";
import { connectForTest, expectSessions, startPostgres } from "./test-database.js";

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const now = new Date("2026-01-01T00:00:00Z");

/** Longer than a test, so that only a lock it lets go of ends a wait. */
const PATIENT = { lockMs: 50_000, transactionMs: 50_000, queryMs: 50_000 };

/** A session stopped by `pauseCounts`, and one that waits for the lock of a base row. */
const PAUSED = "wait_event = 'advisory'";
const WAITS_FOR_BASE = `wait_event_type = 'Lock' and query like 'select %from "bases"%for update%'`;

/**
 * A normal roll of 0 gives dust and 9 a gem; a guaranteed one rolls below 1, so 0 gives the gem.
 * With rolls of 0 alone every third one gives a gem.
 */
const GOLDEN = {
    id: "golden",
    entries: [
        { id: "dust", weight: 9, reward: { resources: { beta: 1 } } },
        { id: "gem", weight: 1, reward: { items: { "crate-alpha": 1 } } },
    ],
    guarantee: { within: 3, entries: ["gem"] },
};
const SECRET = { ...GOLDEN, id: "secret", showOdds: false };
const PLAIN = { id: "plain", entries: [{ id: "x", weight: 1, reward: {} }] };

let postgres: Awaited<ReturnType<typeof startPostgres>>;
let contentPackDir: string;
let databaseUrl: string;
let database: Connection["db"];

beforeAll(async () => {
    postgres = await startPostgres();
    contentPackDir = await copyFixturePack();
    const itemsFile = join(contentPackDir, "items.json");
    const items = JSON.parse(await readFile(itemsFile, "utf8"));
    items.push(
        { id: "golden", effect: { type: "drop", drop: "golden" } },
        { id: "golden-ticket", effect: { type: "drop", drop: "golden" } },
        { id: "key", effect: { type: "drop", drop: "secret" } }
    );
    await writeFile(itemsFile, JSON.stringify(items));
    await writeFile(join(contentPackDir, "drops.json"), JSON.stringify([GOLDEN, SECRET, PLAIN]));
}, 120_000);

afterAll(async () => {
    await postgres?.stop();
    await rm(contentPackDir, { recursive: true, force: true });
});

beforeEach(async () => {
    databaseUrl = await postgres.createDatabase();
    database = connectForTest(databaseUrl);
});

async function startApp(config: Partial<AppConfig> = {}): Promise<FastifyInstance> {
    const app = await createApp({
        databaseUrl,
        contentPackDir,
        authSecret: "test",
        clock: { now: () => now },
        databaseLimits: PATIENT,
        ...config,
    });
    onTestFinished(() => app.close());

    return app;
}

/** A player with a base that holds 100 of each drop item and a crate. */
async function player(app: FastifyInstance) {
    const { headers } = await createAccount(app);
    const founded = await app.inject({ method: "POST", url: "/bases", headers });
    const id = String(founded.json().id);
    await new PgUnitOfWork(database).run(async ({ bases }) => {
        const base = (await bases.findByIdForUpdate(id))!;
        await bases.update({
            ...base,
            items: { golden: 100, "golden-ticket": 100, key: 100, "crate-alpha": 1 },
        });
    });

    return { id, headers };
}

type Player = Awaited<ReturnType<typeof player>>;

const use = (
    app: FastifyInstance,
    owner: Player,
    itemId: string,
    count: number,
    key = crypto.randomUUID()
) =>
    app.inject({
        method: "POST",
        url: `/bases/${owner.id}/items/${itemId}/use`,
        headers: { ...owner.headers, "idempotency-key": key },
        payload: { count },
    });

const countsOf = (app: FastifyInstance, owner: Player, headers = owner.headers) =>
    app.inject({ method: "GET", url: `/bases/${owner.id}/drops`, headers });

/** The saved counts of a base, as its `drop_counts` column holds them. */
const savedCounts = async (baseId: string) =>
    (
        await database.execute<{ drop_counts: unknown }>(
            `select drop_counts from bases where id = '${baseId}'`
        )
    ).rows[0].drop_counts;

/** The version of a base's row, which every save raises. */
const versionOf = async (baseId: string) =>
    (
        await database.execute<{ version: number }>(
            `select version from bases where id = '${baseId}'`
        )
    ).rows[0].version;

/** A saved count of an item. */
const itemRow = (itemId: string, count: number, drop = "golden") => ({
    drop,
    roller: { kind: "item", id: itemId },
    count,
});

/** Stops each save of a base whose drop counts changed right after it is made, until `resume`. */
async function pauseCounts() {
    await database.execute(`
        create function pause() returns trigger language plpgsql as $$ begin
            perform pg_advisory_xact_lock_shared(1);
            return null;
        end $$;
        create constraint trigger pause after update on bases for each row
            when (new.drop_counts is distinct from old.drop_counts) execute function pause();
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

describe("a guarantee over HTTP", () => {
    it("counts across actions, and the third roll in a row gives a gem", async () => {
        const random = fixedRandom([0, 0, 0, 0]);
        const app = await startApp({ random });
        const owner = await player(app);

        const first = await use(app, owner, "golden", 2);
        expect(first.json().opened.entries).toEqual([{ entryId: "dust", times: 2 }]);
        expect(await savedCounts(owner.id)).toEqual([itemRow("golden", 2)]);

        const second = await use(app, owner, "golden", 2);

        expect(second.json().opened.entries).toEqual([
            { entryId: "dust", times: 1 },
            { entryId: "gem", times: 1 },
        ]);
        expect(await savedCounts(owner.id)).toEqual([itemRow("golden", 1)]);
        expect(random.asked).toBe(4);
    });

    it("gives one gem in each 3 of 9 rolls in one use", async () => {
        const app = await startApp({ random: fixedRandom(Array.from({ length: 9 }, () => 0)) });
        const owner = await player(app);

        const answer = await use(app, owner, "golden", 9);

        expect(answer.json().opened.entries).toEqual([
            { entryId: "dust", times: 6 },
            { entryId: "gem", times: 3 },
        ]);
        expect(await savedCounts(owner.id)).toEqual([]);
    });

    it("counts 10,000 rolls one by one in one use, with the server's own luck", async () => {
        const app = await startApp();
        const owner = await player(app);
        await new PgUnitOfWork(database).run(async ({ bases }) => {
            const base = (await bases.findByIdForUpdate(owner.id))!;
            await bases.update({ ...base, items: { golden: 10_000 } });
        });

        const started = performance.now();
        const answer = await use(app, owner, "golden", 10_000);
        const took = performance.now() - started;

        expect(answer.statusCode).toBe(200);
        const timesOf = Object.fromEntries(
            answer
                .json()
                .opened.entries.map(({ entryId, times }: { entryId: string; times: number }) => [
                    entryId,
                    times,
                ])
        );
        expect(timesOf.dust + timesOf.gem).toBe(10_000);
        // No three rolls in a row without a gem.
        expect(timesOf.gem).toBeGreaterThanOrEqual(3333);
        console.info(`a use of 10,000 counted rolls took ${took.toFixed(0)} ms`);
        expect(took).toBeLessThan(5000);
    });

    it("keeps each base's counts and each item's apart", async () => {
        const random = fixedRandom([0, 0, 0, 0, 0]);
        const app = await startApp({ random });
        const [owner, other] = [await player(app), await player(app)];
        await use(app, owner, "golden", 2);

        const ticket = await use(app, owner, "golden-ticket", 1);
        const otherBase = await use(app, other, "golden", 2);

        expect(ticket.json().opened.entries).toEqual([{ entryId: "dust", times: 1 }]);
        expect(otherBase.json().opened.entries).toEqual([{ entryId: "dust", times: 2 }]);
        expect(await savedCounts(owner.id)).toEqual([
            itemRow("golden", 2),
            itemRow("golden-ticket", 1),
        ]);
        expect(await savedCounts(other.id)).toEqual([itemRow("golden", 2)]);
    });

    it("counts nothing again for a request sent twice", async () => {
        const random = fixedRandom([0, 0]);
        const app = await startApp({ random });
        const owner = await player(app);
        const key = crypto.randomUUID();
        const first = await use(app, owner, "golden", 2, key);

        const again = await use(app, owner, "golden", 2, key);

        expect(again.headers["idempotent-replayed"]).toBe("true");
        expect(again.json().opened).toEqual(first.json().opened);
        expect(random.asked).toBe(2);
        expect(await savedCounts(owner.id)).toEqual([itemRow("golden", 2)]);
    });

    it("starts a retried transaction from the saved count", async () => {
        await (await startApp()).close();
        // The first saved result fails as a lost lock would, after the rolls and the base's save.
        const transactions = new PgUnitOfWork(database);
        let armed = false;
        let retries = 0;
        const failOnce = (actionKeys: ActionKeyRepository): ActionKeyRepository => ({
            claim: (action, at) => actionKeys.claim(action, at),
            prune: (before, limit) => actionKeys.prune(before, limit),
            saveResult: async (action, result) => {
                if (armed && retries === 0) {
                    retries += 1;
                    throw new RetryWork();
                }
                await actionKeys.saveResult(action, result);
            },
        });
        const unitOfWork: NotingUnitOfWork = {
            run: (work) =>
                transactions.run((repositories) =>
                    work({ ...repositories, actionKeys: failOnce(repositories.actionKeys) })
                ),
            runNoting: (work, note) => transactions.runNoting(work, note),
            runWithoutWorkLock: (work) => transactions.runWithoutWorkLock(work),
            runLong: (work) => transactions.runLong(work),
            runAlone: (work) => transactions.runAlone(work),
            tryAlone: (work) => transactions.tryAlone(work),
        };
        // From a saved count of 1, the first try rolls dust and then a guaranteed gem. The second
        // starts from 1 again: a lucky 9 gives a gem, and its next roll is a normal one, which 9
        // would fail if it were guaranteed.
        const random = fixedRandom([0, 5, 0, 9, 0]);
        const services = createServices({
            pack: loadContentPack(contentPackDir),
            packIdentity: unbootedPack,
            clock: { now: () => now },
            random,
            unitOfWork,
            domainEvents: new DomainEventBus(() => {}),
            auth: TEST_AUTH,
        });
        const app = withActionKeys(buildApi(services, TEST_API));
        onTestFinished(() => app.close());
        const owner = await player(app);
        await use(app, owner, "golden", 1);
        armed = true;

        const answer = await use(app, owner, "golden", 2);

        expect(answer.statusCode).toBe(200);
        expect(retries).toBe(1);
        expect(random.asked).toBe(5);
        expect(answer.json().opened.entries).toEqual([
            { entryId: "dust", times: 1 },
            { entryId: "gem", times: 1 },
        ]);
        expect(await savedCounts(owner.id)).toEqual([itemRow("golden", 1)]);
    });

    it("lets a use on another server wait for the count of one in progress", async () => {
        const [random, otherRandom] = [fixedRandom([0, 0]), fixedRandom([0])];
        const app = await startApp({ random });
        const other = await startApp({ random: otherRandom });
        const owner = await player(app);
        await use(app, owner, "golden", 1);
        const resume = await pauseCounts();

        // The first use has written a count of 2 and holds the base; the second must read it.
        const first = use(app, owner, "golden", 1);
        await expectSessions(database, PAUSED, 1);
        const second = use(other, owner, "golden", 1);
        await expectSessions(database, WAITS_FOR_BASE, 1);
        await resume();
        const answers = [await first, await second];

        expect(answers.map(({ statusCode }) => statusCode)).toEqual([200, 200]);
        expect(answers[0].json().opened.entries).toEqual([{ entryId: "dust", times: 1 }]);
        expect(answers[1].json().opened.entries).toEqual([{ entryId: "gem", times: 1 }]);
        expect(await savedCounts(owner.id)).toEqual([]);
    });

    it("changes the counts only when a roll changes them", async () => {
        const random = fixedRandom([9, 0, 0, 0]);
        const app = await startApp({ random });
        const owner = await player(app);
        await database.execute(`
            create table count_changes (base_id uuid);
            create function log_count_change() returns trigger language plpgsql as $$ begin
                insert into count_changes values (new.id);
                return null;
            end $$;
            create trigger log_count_change after update on bases for each row
                when (new.drop_counts is distinct from old.drop_counts)
                execute function log_count_change();
        `);
        const changes = async () =>
            (
                await database.execute<{ count: number }>(
                    `select count(*)::int as count from count_changes where base_id = '${owner.id}'`
                )
            ).rows[0].count;
        const before = await versionOf(owner.id);

        // A lucky first roll leaves the count at 0, and another item has none: the base is saved
        // twice, and its counts stay as they were.
        await use(app, owner, "golden", 1);
        await use(app, owner, "crate-alpha", 1);
        expect(await versionOf(owner.id)).toBe(before + 2);
        expect(await savedCounts(owner.id)).toEqual([]);
        expect(await changes()).toBe(0);

        // A miss, a miss, and the guaranteed gem.
        const counts: Array<unknown> = [];
        for (let roll = 0; roll < 3; roll++) {
            await use(app, owner, "golden", 1);
            counts.push(await savedCounts(owner.id));
        }
        expect(counts).toEqual([[itemRow("golden", 1)], [itemRow("golden", 2)], []]);
        expect(await changes()).toBe(3);
        expect(random.asked).toBe(4);
    });
});

describe("what players see of a guarantee", () => {
    it("lists every item's count on a table that shows its chances, also at 0", async () => {
        const app = await startApp({ random: fixedRandom([0, 0]) });
        const owner = await player(app);

        const before = await countsOf(app, owner);
        await use(app, owner, "golden", 2);
        const after = await countsOf(app, owner);

        expect(before.statusCode).toBe(200);
        expect(before.json()).toEqual([
            { drop: "golden", itemId: "golden", count: 0, guaranteedIn: 3 },
            { drop: "golden", itemId: "golden-ticket", count: 0, guaranteedIn: 3 },
        ]);
        expect(after.json()).toEqual([
            { drop: "golden", itemId: "golden", count: 2, guaranteedIn: 1 },
            { drop: "golden", itemId: "golden-ticket", count: 0, guaranteedIn: 3 },
        ]);
    });

    it("lists the counts of the base's owner only", async () => {
        const app = await startApp();
        const [owner, stranger] = [await player(app), await player(app)];

        const strangers = await countsOf(app, owner, stranger.headers);
        const nobody = await countsOf(app, owner, {});

        expect([strangers.statusCode, strangers.json().error]).toEqual([404, "NOT_FOUND"]);
        expect(nobody.statusCode).toBe(401);
    });

    it("is read without saving anything", async () => {
        const app = await startApp({ random: fixedRandom([0]) });
        const owner = await player(app);
        await use(app, owner, "golden", 1);
        const before = await versionOf(owner.id);

        const answer = await countsOf(app, owner);

        expect(answer.statusCode).toBe(200);
        expect(await versionOf(owner.id)).toEqual(before);
    });

    it("shows a table's guarantee beside the chances of a normal roll", async () => {
        const app = await startApp();
        const { headers } = await player(app);

        const golden = await app.inject({ method: "GET", url: "/drops/golden", headers });
        const plain = await app.inject({ method: "GET", url: "/drops/plain", headers });

        expect(golden.json()).toMatchObject({
            entries: [
                { entryId: "dust", chance: 90 },
                { entryId: "gem", chance: 10 },
            ],
            guarantee: { within: 3, entries: ["gem"] },
        });
        expect(Object.keys(golden.json().guarantee)).toEqual(["within", "entries"]);
        expect(plain.json().guarantee).toBeNull();
    });

    it("shows nothing of the guarantee or the count of a hidden table", async () => {
        const app = await startApp({ random: fixedRandom([0, 0]) });
        const owner = await player(app);

        const used = await use(app, owner, "key", 2);
        const counts = await countsOf(app, owner);
        const chances = await app.inject({
            method: "GET",
            url: "/drops/secret",
            headers: owner.headers,
        });
        const base = await app.inject({
            method: "GET",
            url: `/bases/${owner.id}`,
            headers: owner.headers,
        });

        expect(await savedCounts(owner.id)).toEqual([itemRow("key", 2, "secret")]);
        expect(Object.keys(used.json().opened)).toEqual(["drop", "entries", "reward"]);
        expect(counts.body).not.toMatch(/secret|"key"/);
        expect([chances.statusCode, chances.json().error]).toEqual([404, "ODDS_HIDDEN"]);
        for (const answer of [used, chances, base]) {
            expect(answer.body).not.toMatch(/guarant|within|dropCounts/i);
        }
    });
});
