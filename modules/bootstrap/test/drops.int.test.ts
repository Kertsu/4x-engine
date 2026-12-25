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
import { untilTaken } from "./action-requests.js";
import { copyFixturePack, unbootedPack } from "./content-packs.js";
import { fixedRandom } from "./fixed-random.js";
import { WAITS_FOR_KEY } from "./postgres-locks.js";
import { createApp, TEST_AUTH, withActionKeys, TEST_API } from "./test-app.js";
import { connectForTest, expectSessions, startPostgres } from "./test-database.js";

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const now = new Date("2026-01-01T00:00:00Z");

/** Longer than a test, so that only a lock it lets go of ends a wait. */
const PATIENT = { lockMs: 50_000, transactionMs: 50_000, queryMs: 50_000 };

/** A session stopped by `pauseActions`. */
const PAUSED = "wait_event = 'advisory'";

/** Rolls of 0 give a crate, 1 gives beta, and 2 and 3 give nothing. */
const EGG = {
    id: "egg",
    entries: [
        { id: "crate", weight: 1, reward: { items: { "crate-alpha": 1 } } },
        { id: "beta", weight: 1, reward: { resources: { beta: 100 } } },
        { id: "nothing", weight: 2, reward: {} },
    ],
};

let postgres: Awaited<ReturnType<typeof startPostgres>>;
let contentPackDir: string;
let databaseUrl: string;
let database: Connection["db"];

beforeAll(async () => {
    postgres = await startPostgres();
    contentPackDir = await copyFixturePack();
    const itemsFile = join(contentPackDir, "items.json");
    const items = JSON.parse(await readFile(itemsFile, "utf8"));
    items.push({ id: "egg", effect: { type: "drop", drop: "egg" } });
    await writeFile(itemsFile, JSON.stringify(items));
    const secret = { id: "secret", showOdds: false, entries: [{ id: "x", weight: 1, reward: {} }] };
    await writeFile(join(contentPackDir, "drops.json"), JSON.stringify([EGG, secret]));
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

/** A player with a base that holds `eggs` eggs and no beta. */
async function player(app: FastifyInstance, eggs = 5) {
    const { headers } = await createAccount(app);
    const founded = await app.inject({ method: "POST", url: "/bases", headers });
    const id = String(founded.json().id);
    await new PgUnitOfWork(database).run(async ({ bases }) => {
        const base = (await bases.findByIdForUpdate(id))!;
        await bases.update({
            ...base,
            resources: { ...base.resources, beta: 0 },
            items: { egg: eggs },
        });
    });

    return {
        id,
        headers,
        read: async () =>
            (await app.inject({ method: "GET", url: `/bases/${id}`, headers })).json(),
    };
}

type Player = Awaited<ReturnType<typeof player>>;

const useEggs = (app: FastifyInstance, owner: Player, count: number, key = crypto.randomUUID()) =>
    app.inject({
        method: "POST",
        url: `/bases/${owner.id}/items/egg/use`,
        headers: { ...owner.headers, "idempotency-key": key },
        payload: { count },
    });

const isRepeat = ({ headers }: { headers: Record<string, unknown> }) =>
    headers["idempotent-replayed"] === "true";

/** Stops each action right after it saved its key, until `resume`. */
async function pauseActions() {
    await database.execute(`
        create function pause() returns trigger language plpgsql as $$ begin
            perform pg_advisory_xact_lock_shared(1);
            return null;
        end $$;
        create constraint trigger pause after insert on action_keys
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

describe("using drop items", () => {
    it("answers with the base and what was really credited", async () => {
        const random = fixedRandom([0, 1, 1, 2]);
        const app = await startApp({ random });
        const owner = await player(app);

        const answer = await useEggs(app, owner, 4);

        expect(answer.statusCode).toBe(200);
        expect(random.asked).toBe(4);
        expect(answer.json()).toMatchObject({
            id: owner.id,
            items: { egg: 1, "crate-alpha": 1 },
            resources: { beta: { amount: 200 } },
            opened: {
                drop: "egg",
                entries: [
                    { entryId: "crate", times: 1 },
                    { entryId: "beta", times: 2 },
                    { entryId: "nothing", times: 1 },
                ],
                reward: { resources: { beta: 200 }, items: { "crate-alpha": 1 }, debtPaid: {} },
            },
        });
    });

    it("answers a repeat with the same result, and rolls nothing new", async () => {
        const random = fixedRandom([1, 3]);
        const app = await startApp({ random });
        const owner = await player(app);
        const key = crypto.randomUUID();
        const first = await useEggs(app, owner, 2, key);

        const again = await useEggs(app, owner, 2, key);

        expect(isRepeat(again)).toBe(true);
        expect(again.json().opened).toEqual(first.json().opened);
        expect(again.json().opened.entries).toEqual([
            { entryId: "beta", times: 1 },
            { entryId: "nothing", times: 1 },
        ]);
        expect(random.asked).toBe(2);
        expect(await owner.read()).toMatchObject({
            items: { egg: 3 },
            resources: { beta: { amount: 100 } },
        });
    });

    it("rolls once for two copies at the same moment, on two servers", async () => {
        const random = fixedRandom([0, 0, 1]);
        const [app, other] = [await startApp({ random }), await startApp({ random })];
        const owner = await player(app);
        const key = crypto.randomUUID();
        const resume = await pauseActions();

        const first = useEggs(app, owner, 3, key);
        await expectSessions(database, PAUSED, 1);
        const second = untilTaken(() => useEggs(other, owner, 3, key));
        await expectSessions(database, WAITS_FOR_KEY, 1);
        await resume();
        const answers = [await first, await second];

        expect(answers.map(({ statusCode }) => statusCode)).toEqual([200, 200]);
        expect(answers.map(isRepeat)).toEqual([false, true]);
        expect(answers[1].json().opened).toEqual(answers[0].json().opened);
        expect(random.asked).toBe(3);
        expect(await owner.read()).toMatchObject({
            items: { egg: 2, "crate-alpha": 2 },
            resources: { beta: { amount: 100 } },
        });
    });

    it("keeps nothing of a roll whose transaction was retried", async () => {
        await (await startApp()).close();
        // The first saved result fails as a lost lock would, after the roll and the base's save.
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
        // Three crates in the first try, three times beta in the second.
        const random = fixedRandom([0, 0, 0, 1, 1, 1]);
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
        const key = crypto.randomUUID();
        armed = true;

        const answer = await useEggs(app, owner, 3, key);

        expect(answer.statusCode).toBe(200);
        expect(retries).toBe(1);
        expect(random.asked).toBe(6);
        const second = {
            drop: "egg",
            entries: [{ entryId: "beta", times: 3 }],
            reward: { resources: { beta: 300 }, items: {}, debtPaid: {} },
        };
        expect(answer.json().opened).toEqual(second);
        const base = await owner.read();
        expect(base.items).toEqual({ egg: 2 });
        expect(base.resources.beta.amount).toBe(300);
        const again = await useEggs(app, owner, 3, key);
        expect(isRepeat(again)).toBe(true);
        expect(again.json().opened).toEqual(second);
        expect(random.asked).toBe(6);
    });

    it("rolls nothing and spends nothing without enough items", async () => {
        const random = fixedRandom([]);
        const app = await startApp({ random });
        const owner = await player(app, 2);

        const answer = await useEggs(app, owner, 3);

        expect(answer.statusCode).toBe(409);
        expect(answer.json().error).toBe("INSUFFICIENT_ITEMS");
        expect(random.asked).toBe(0);
        expect((await owner.read()).items).toEqual({ egg: 2 });
    });

    it("refuses more than 10,000 at once before anything is rolled", async () => {
        const random = fixedRandom([]);
        const app = await startApp({ random });
        const owner = await player(app, 10_001);

        const answer = await useEggs(app, owner, 10_001);

        expect([answer.statusCode, answer.json().error]).toEqual([400, "BAD_REQUEST"]);
        expect(random.asked).toBe(0);
        expect((await owner.read()).items).toEqual({ egg: 10_001 });
    });

    it("answers other items with the base alone, also on a repeat", async () => {
        const app = await startApp({ random: fixedRandom([]) });
        const owner = await player(app);
        await new PgUnitOfWork(database).run(async ({ bases }) => {
            const base = (await bases.findByIdForUpdate(owner.id))!;
            await bases.update({ ...base, items: { "crate-alpha": 2 } });
        });
        const key = crypto.randomUUID();
        const use = () =>
            app.inject({
                method: "POST",
                url: `/bases/${owner.id}/items/crate-alpha/use`,
                headers: { ...owner.headers, "idempotency-key": key },
            });

        const first = await use();
        const again = await use();

        expect(first.statusCode).toBe(200);
        expect(first.json()).not.toHaveProperty("opened");
        expect(first.json().items).toEqual({ "crate-alpha": 1 });
        expect(isRepeat(again)).toBe(true);
        expect(again.json()).not.toHaveProperty("opened");
        expect(again.json().items).toEqual({ "crate-alpha": 1 });
    });
});

const chancesOf = (app: FastifyInstance, dropId: string, headers: Record<string, string>) =>
    app.inject({ method: "GET", url: `/drops/${dropId}`, headers });

describe("the chances of a table", () => {
    it("are worked out from the weights it rolls with", async () => {
        const app = await startApp();
        const { headers } = await player(app);

        const answer = await chancesOf(app, "egg", headers);

        expect(answer.statusCode).toBe(200);
        expect(answer.json()).toEqual({
            drop: "egg",
            entries: [
                {
                    entryId: "crate",
                    reward: { resources: {}, items: { "crate-alpha": 1 } },
                    chance: 25,
                },
                { entryId: "beta", reward: { resources: { beta: 100 }, items: {} }, chance: 25 },
                { entryId: "nothing", reward: { resources: {}, items: {} }, chance: 50 },
            ],
            guarantee: null,
        });
    });

    it("are refused for a table that hides them, one that doesn't exist, and a stranger", async () => {
        const app = await startApp();
        const { headers } = await player(app);

        const hidden = await chancesOf(app, "secret", headers);
        const unknown = await chancesOf(app, "nest", headers);
        const stranger = await chancesOf(app, "egg", {});

        expect([hidden.statusCode, hidden.json().error]).toEqual([404, "ODDS_HIDDEN"]);
        expect([unknown.statusCode, unknown.json().error]).toEqual([404, "UNKNOWN_DROP"]);
        expect(stranger.statusCode).toBe(401);
    });
});
