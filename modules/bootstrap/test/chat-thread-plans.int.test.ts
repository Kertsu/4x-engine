import { randomUUID } from "node:crypto";
import { rm } from "node:fs/promises";

import { createServices, DomainEventBus } from "@4x-engine/application";
import { CHAT_THREADS_PAGE_SIZE } from "@4x-engine/core";
import { openFirstWorld, PgUnitOfWork, runMigrations } from "@4x-engine/persistence";
import { afterAll, beforeAll, expect, it, onTestFinished } from "vitest";

import { cryptoRandom, loadContentPack } from "../src/app.js";
import { createPack, unbootedPack } from "./content-packs.js";
import { connectRecordingPlans, nodesOf, sendPlansAsNotices } from "./query-plans.js";
import { TEST_AUTH } from "./test-app.js";
import { connectForTest, startPostgres } from "./test-database.js";

const now = new Date("2026-01-01T00:00:00Z");

/** Enough that Postgres only reads a table in full when no index fits the query. */
const BASES = 30_000;
/** The threads of the base that lists them; every other base has one or two with others too. */
const THREADS = 10_000;
/** That base: in the middle of all ids, so it is the lower one in half of its threads. */
const busy = "80000000-0000-4000-8000-000000000000";

let postgres: Awaited<ReturnType<typeof startPostgres>>;

beforeAll(async () => {
    postgres = await startPostgres();
}, 120_000);

afterAll(() => postgres?.stop());

/**
 * A database with the threads of `busy`, one of `quiet`, and one or two of every other base, none
 * of them read, with two messages each. Each base has also read its world's channel and its
 * alliance's.
 */
async function databaseWithThreads() {
    const databaseUrl = await postgres.createDatabase();
    const setup = connectForTest(databaseUrl);
    await runMigrations(setup);
    await openFirstWorld(setup, now);
    const quiet = randomUUID();
    await setup.execute(`
        create table others as
            select i, gen_random_uuid() as id, gen_random_uuid() as alliance_id
            from generate_series(1, ${BASES}) i
            union all values (0, '${busy}'::uuid, gen_random_uuid()),
                (-1, '${quiet}'::uuid, gen_random_uuid());
        insert into accounts (id, created_at) select id, now() from others;
        insert into bases (id, account_id, home_world_id, map_world_id, name, resources,
                resources_at, buildings, x, y, version)
            select others.id, others.id, worlds.id, worlds.id, 'base ' || i, '{}', now(), '{}', i, i, 1
            from others, worlds;
        insert into alliances (id, world_id, name, tag, leader_base_id, created_at)
            select alliance_id, worlds.id, 'alliance ' || i, 'T' || i, others.id, now()
            from others, worlds;
        insert into alliance_memberships (base_id, alliance_id, joined_at)
            select id, alliance_id, now() from others;
        create table pairs as
            select '${busy}'::uuid as one, id as two, i from others where i between 1 and ${THREADS}
            union all select '${quiet}'::uuid, id, i from others where i = 1
            union all select one.id, two.id, one.i from others one
                join others two on two.i = one.i + 1 where one.i >= 1;
        insert into chat_channels (key, kind, lower_base_id, higher_base_id, last_seq, last_posted_at)
            select 'direct:' || least(one, two) || ':' || greatest(one, two), 'direct',
                least(one, two), greatest(one, two), 2, timestamptz '2025-01-01' + i * interval '1 minute'
            from pairs;
        insert into chat_messages (channel_key, seq, id, kind, author_base_id, author, text, posted_at)
            select key, seq, gen_random_uuid(), 'text', lower_base_id, '{}', 'Hello', last_posted_at
            from chat_channels, generate_series(1, 2) seq;
        insert into chat_channels (key, kind, last_seq, last_posted_at)
            select 'world:' || id, 'world', 2, now() from worlds
            union all select 'alliance:' || alliance_id, 'alliance', 2, now() from others;
        insert into chat_reads (channel_key, base_id, read_seq)
            select 'world:' || worlds.id, others.id, 1 from others, worlds
            union all select 'alliance:' || alliance_id, id, 1 from others;
        analyze;
    `);
    await sendPlansAsNotices(setup, { analyze: true });

    return { databaseUrl, setup, quiet };
}

/** The services on the database, and the plans of the queries they run. */
async function servicesOn(databaseUrl: string) {
    const { database, plans } = connectRecordingPlans(databaseUrl);
    const directory = await createPack({
        resources: [{ id: "supply", defaultStorage: 100 }],
        buildings: [{ id: "hall", levels: [{ buildSeconds: 1 }] }],
        chat: { world: { keep: 5000 }, alliance: {}, direct: {} },
    });
    onTestFinished(() => rm(directory, { force: true, recursive: true }));
    const services = createServices({
        pack: loadContentPack(directory),
        packIdentity: unbootedPack,
        clock: { now: () => now },
        random: cryptoRandom,
        unitOfWork: new PgUnitOfWork(database),
        domainEvents: new DomainEventBus(() => {}),
        auth: TEST_AUTH,
    });

    return { services, plans };
}

it("lists a page of threads without reading the others, or any thread on its own", async () => {
    const { databaseUrl, quiet } = await databaseWithThreads();
    const {
        services: { chat },
        plans,
    } = await servicesOn(databaseUrl);

    const list = async (baseId: string, after?: string | null) => {
        plans.length = 0;
        const [time, otherBaseId] = after?.split("/") ?? [];
        const page = await chat.listThreads(
            baseId,
            baseId,
            time ? { lastPostedAt: new Date(time), otherBaseId } : undefined
        );
        return { page, plans: [...plans] };
    };
    const first = await list(busy);
    const second = await list(busy, first.page.next);
    // In the middle of the list, a page costs as much as the first.
    const middle = await list(busy, `2025-01-02T17:40:00.000Z/${randomUUID()}`);
    const single = await list(quiet);

    expect(single.page.threads).toHaveLength(1);
    for (const { page, plans: used } of [first, second, middle]) {
        expect(page.threads).toHaveLength(CHAT_THREADS_PAGE_SIZE);
        // Both messages of a thread are of its lower base.
        for (const { otherBaseId, unread } of page.threads) {
            expect(unread).toBe(otherBaseId < busy ? 2 : 0);
        }
        // As many queries for a page as for one thread.
        expect(used).toHaveLength(single.plans.length);
        const nodes = used.flatMap(nodesOf);
        expect(nodes.map((node) => node["Relation Name"])).toEqual(
            expect.arrayContaining(["chat_channels", "chat_messages", "bases", "alliances"])
        );
        for (const node of nodes) {
            expect(node["Node Type"], JSON.stringify(node)).not.toBe("Seq Scan");
            const read = (node["Actual Rows"] ?? 0) + (node["Rows Removed by Filter"] ?? 0);
            // The two halves of the list each stop after a page and the thread after it.
            expect(read * (node["Actual Loops"] ?? 1), JSON.stringify(node)).toBeLessThanOrEqual(
                2 * (CHAT_THREADS_PAGE_SIZE + 1)
            );
        }
    }
}, 120_000);

it("deletes an account's threads with as many queries for thousands as for one", async () => {
    const { databaseUrl, setup, quiet } = await databaseWithThreads();
    const {
        services: { accountDeletions },
        plans,
    } = await servicesOn(databaseUrl);
    const ofBases = `from chat_channels
        where lower_base_id in ('${quiet}', '${busy}') or higher_base_id in ('${quiet}', '${busy}')`;
    // Every other account is deleted already, so all threads of the two go.
    await setup.execute(`
        update accounts set deletion_requested_at = created_at, deletes_at = created_at,
            deleted_at = created_at where id not in ('${quiet}', '${busy}');
        analyze accounts;
    `);

    const carryOut = async (accountId: string) => {
        const date = `timestamptz '${now.toISOString()}' - interval '1 day'`;
        await setup.execute(`update accounts set deletion_requested_at = ${date},
            deletes_at = ${date} where id = '${accountId}'`);
        plans.length = 0;
        expect(await accountDeletions.deleteDue()).toEqual({
            deletedAccounts: 1,
            failedAccountDeletions: 0,
            pendingBases: [],
        });
        return [...plans];
    };
    const one = await carryOut(quiet);
    const { rows: before } = await setup.execute(`select key ${ofBases}`);
    const thousands = await carryOut(busy);
    const { rows: after } = await setup.execute(`select key ${ofBases}`);

    expect([before.length, after.length]).toEqual([THREADS, 0]);
    expect(thousands).toHaveLength(one.length);
    // The deletion of an account with one thread reads no other thread.
    const chatNodes = one
        .flatMap(nodesOf)
        .filter((node) => node["Relation Name"]?.startsWith("chat_"));
    expect(chatNodes).not.toEqual([]);
    for (const node of chatNodes) {
        expect(node["Node Type"], JSON.stringify(node)).not.toBe("Seq Scan");
    }
}, 120_000);

it("sums up a full channel in few statements, along indexes, whatever is unread", async () => {
    const { databaseUrl, setup, quiet } = await databaseWithThreads();
    const { services, plans } = await servicesOn(databaseUrl);
    const KEPT = 5000;
    // Every message of the world is of `quiet`, and all but the first are unread for every base.
    await setup.execute(`
        insert into chat_messages (channel_key, seq, id, kind, author_base_id, author, text, posted_at)
            select key, seq, gen_random_uuid(), 'text', '${quiet}', '{}', 'Hello', now()
            from chat_channels, generate_series(1, ${KEPT}) seq where kind = 'world';
        update chat_channels set last_seq = ${KEPT} where kind = 'world';
        analyze chat_messages;
        analyze chat_channels;
    `);

    const summaryOf = async (baseId: string) => {
        plans.length = 0;
        const { world } = await services.chat.summary(baseId, baseId);
        const nodes = plans.flatMap(nodesOf);
        for (const node of nodes.filter((step) => step["Relation Name"])) {
            expect(node["Node Type"], JSON.stringify(node)).toMatch(/^(Bitmap )?Index|^Bitmap/);
        }
        const read = nodes
            .filter((node) => node["Index Name"] === "chat_messages_channel_key_seq_pk")
            .map((node) => (node["Actual Rows"] ?? 0) + (node["Rows Removed by Filter"] ?? 0));
        return { unread: world?.unread, statements: plans.length, read: Math.max(...read) };
    };

    // The work lock, the base, the world's channel, the alliance, its channel, the threads.
    const statements = 6;
    expect(await summaryOf(busy)).toEqual({ unread: 100, statements, read: 100 });
    // The most there is to read: all of the messages are the base's own.
    expect(await summaryOf(quiet)).toEqual({ unread: 0, statements, read: KEPT - 1 });
    for (const baseId of [busy, quiet]) {
        await services.chat.markRead(baseId, baseId, { kind: "world" }, KEPT);
        expect(await summaryOf(baseId)).toEqual({ unread: 0, statements, read: 0 });
    }
}, 120_000);

it("sums up thousands of threads by reading as few as it counts, read or unread", async () => {
    const { databaseUrl, setup, quiet } = await databaseWithThreads();
    const { services, plans } = await servicesOn(databaseUrl);
    /** The summary's direct part, for which no step of its statement may read over `most` rows. */
    const directOf = async (baseId: string, most: number) => {
        plans.length = 0;
        const { direct } = await services.chat.summary(baseId, baseId);
        const nodes = nodesOf(plans.at(-1)!).filter((node) => node["Relation Name"]);
        expect(nodes).not.toEqual([]);
        for (const node of nodes) {
            expect(node["Node Type"], JSON.stringify(node)).toMatch(/^Index/);
            const read = (node["Actual Rows"] ?? 0) + (node["Rows Removed by Filter"] ?? 0);
            expect(read * (node["Actual Loops"] ?? 1), JSON.stringify(node)).toBeLessThanOrEqual(
                most
            );
        }
        return direct;
    };

    // Of 10,000 threads, those with a base of a lower id have two messages for `busy`.
    expect(await directOf(busy, 100)).toEqual({ unreadThreads: 100, unread: 100 });

    // All of them have some.
    await setup.execute(`
        update chat_messages set author_base_id = case
                when lower_base_id = '${busy}' then higher_base_id else lower_base_id end
            from chat_channels where key = channel_key and '${busy}' in (lower_base_id, higher_base_id);
        analyze chat_messages;
    `);
    expect(await directOf(busy, 100)).toEqual({ unreadThreads: 100, unread: 100 });

    // All read, as marks leave them, but for the one that is highest in the index.
    const { rows } = await setup.execute<{ id: string }>(`
        select max(author_base_id::text) as id from chat_messages
        where recipient_base_id = '${busy}'
    `);
    await setup.execute(`
        insert into chat_reads (channel_key, base_id, read_seq)
            select key, '${busy}', last_seq from chat_channels
            where '${busy}' in (lower_base_id, higher_base_id)
                and '${rows[0].id}' not in (lower_base_id::text, higher_base_id::text);
        update chat_messages set read_by_recipient = true
            where recipient_base_id = '${busy}' and author_base_id <> '${rows[0].id}';
        analyze chat_messages;
        analyze chat_reads;
    `);
    expect(await directOf(busy, 2)).toEqual({ unreadThreads: 1, unread: 2 });
    const address = { kind: "direct", otherBaseId: rows[0].id } as const;
    plans.length = 0;
    await services.chat.markRead(busy, busy, address, 2);
    for (const node of plans.flatMap(nodesOf).filter((step) => step["Relation Name"])) {
        expect(node["Node Type"], JSON.stringify(node)).not.toBe("Seq Scan");
    }
    expect(await directOf(busy, 1)).toEqual({ unreadThreads: 0, unread: 0 });
    expect((await directOf(quiet, 2))?.unreadThreads).toBeLessThanOrEqual(1);
}, 120_000);

it("reads as few when Postgres expects few unread messages, as when most were read", async () => {
    const { databaseUrl, setup } = await databaseWithThreads();
    const { services, plans } = await servicesOn(databaseUrl);
    // The statistics are from before the messages came that `busy` hasn't read.
    await setup.execute(`
        alter table chat_messages set (autovacuum_enabled = false);
        update chat_messages set read_by_recipient = true;
        analyze chat_messages;
        update chat_messages set read_by_recipient = false where recipient_base_id = '${busy}';
    `);

    plans.length = 0;
    const { direct } = await services.chat.summary(busy, busy);
    expect(direct).toEqual({ unreadThreads: 100, unread: 100 });
    for (const node of nodesOf(plans.at(-1)!).filter((step) => step["Relation Name"])) {
        const read = (node["Actual Rows"] ?? 0) + (node["Rows Removed by Filter"] ?? 0);
        expect(read * (node["Actual Loops"] ?? 1), JSON.stringify(node)).toBeLessThanOrEqual(100);
    }
}, 120_000);
