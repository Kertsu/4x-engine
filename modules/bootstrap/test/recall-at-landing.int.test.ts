import { connect, PgUnitOfWork } from "@4x-engine/persistence";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, expect, it, vi } from "vitest";

import { createAccount } from "./accounts.js";
import { attackPack, RALLY_WAIT_SECONDS, removePack } from "./attack-players.js";
import { createApp } from "./test-app.js";
import { expectSessions, startPostgres } from "./test-database.js";

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

let contentPackDir: string;
let timestamp = Date.parse("2026-01-01T00:00:00Z");
const clock = { now: () => new Date(timestamp) };
let postgres: Awaited<ReturnType<typeof startPostgres>> | undefined;
let app: FastifyInstance;
let database: ReturnType<typeof connect>;
let transactions: PgUnitOfWork;

beforeAll(async () => {
    contentPackDir = await attackPack();
    postgres = await startPostgres();
    const databaseUrl = await postgres.createDatabase();
    app = await createApp({
        databaseUrl,
        contentPackDir,
        authSecret: "test",
        clock,
    });
    database = connect(databaseUrl);
    transactions = new PgUnitOfWork(database.db);
}, 120_000);

afterAll(async () => {
    await database?.close();
    await app?.close();
    await postgres?.stop();
    await removePack(contentPackDir);
});

type Marches = { marches: Array<{ id: string; arrivesAt: string }> };

async function player(units: number) {
    const { headers } = await createAccount(app);
    const founded = await app.inject({ method: "POST", url: "/bases", headers });
    const { id } = founded.json<{ id: string }>();
    await transactions.run(async ({ bases }) => {
        const base = (await bases.findByIdForUpdate(id))!;
        await bases.update({
            ...base,
            units: { "unit-a": units },
            resources: { ...base.resources, alpha: 1000 },
        });
    });
    const request = (method: "GET" | "POST" | "PUT", path: string, payload?: object) =>
        app.inject({ method, url: `/bases/${id}${path}`, headers, payload });

    return {
        id,
        get: async () => (await request("GET", "")).json(),
        /** As it was last saved. */
        stored: async () => (await transactions.run(({ bases }) => bases.findById(id)))!,
        /** Settles the base and saves it. */
        save: () => request("PUT", "/formations/0", { army: {}, defends: false }),
        recall: (marchId: string) => request("POST", `/marches/${marchId}/recall`),
        reports: async () => (await request("GET", "/reports")).json().reports,
        attack: async (targetId: string) => {
            const sent = await request("POST", "/marches", {
                baseId: targetId,
                army: { "unit-a": units },
            });
            expect(sent.statusCode, sent.body).toBe(201);
            const { id: marchId, arrivesAt } = sent.json<Marches>().marches.at(-1)!;
            return { marchId, arrivesAt: Date.parse(arrivesAt) };
        },
        /** Starts a rally of an alliance of its own. */
        rally: async (targetId: string) => {
            await request("POST", "/alliance", { name: `A ${id.slice(0, 8)}` });
            const sent = await request("POST", "/rallies", {
                baseId: targetId,
                waitSeconds: RALLY_WAIT_SECONDS,
                army: { "unit-a": units },
            });
            expect(sent.statusCode, sent.body).toBe(201);
            return { rallyId: sent.json<Marches>().marches.at(-1)!.id };
        },
    };
}

it("settles a defender without the attack that is recalled while it is saved", async () => {
    const [attacker, defender] = [await player(5), await player(1)];
    const { marchId, arrivesAt } = await attacker.attack(defender.id);

    let recalling: ReturnType<typeof attacker.recall> | undefined;
    let saving: ReturnType<typeof defender.save> | undefined;
    await database.db.transaction(async (holder) => {
        await holder.execute(`select from marches where id = '${marchId}' for update`);
        // It has removed the attack, and waits to save its march.
        timestamp = arrivesAt - 1;
        recalling = (async () => attacker.recall(marchId))();
        await expectSessions(
            database.db,
            `wait_event_type = 'Lock' and query like 'update "marches"%'`,
            1
        );
        // The attack is still on the list for the defender, and overdue by now. The recall holds
        // both bases.
        timestamp = arrivesAt;
        saving = (async () => defender.save())();
        await expectSessions(
            database.db,
            `wait_event_type = 'Lock' and query like '%from "bases"%for update'`,
            1
        );
    });

    expect((await recalling)?.statusCode).toBe(200);
    expect((await saving)?.statusCode).toBe(200);
    expect(await defender.get()).toMatchObject({
        units: { "unit-a": 1 },
        resources: { alpha: { amount: 1000 } },
        incoming: [],
    });
    expect(await defender.reports()).toEqual([]);
    expect((await attacker.get()).marches[0].result).toEqual({ outcome: "recalled" });
});

it("keeps the first result of a rally when one unit of work saves its target twice", async () => {
    const [leader, defender] = [await player(5), await player(1)];
    const { rallyId } = await leader.rally(defender.id);

    await transactions.run(async ({ bases, attacks }) => {
        const base = (await bases.findByIdForUpdate(defender.id))!;
        const endedAs = (outcome: "no-target" | "recalled") =>
            base.incoming.map((attack) => ({ ...attack, result: { outcome } }));
        await bases.update({ ...base, incoming: endedAs("no-target") });
        await bases.update({ ...base, incoming: endedAs("recalled"), version: base.version + 1 });
        expect(await attacks.result(rallyId)).toEqual({ outcome: "no-target" });
    });

    expect(await defender.get()).toMatchObject({ incoming: [] });
});

it("doesn't let a march turn around that has taken its loot already", async () => {
    const [attacker, defender] = [await player(5), await player(1)];
    const { marchId, arrivesAt } = await attacker.attack(defender.id);
    const stored = async () => {
        const bases = [await attacker.stored(), await defender.stored()];
        return bases.reduce((sum, { resources }) => sum + resources.beta, 0);
    };
    const before = await stored();

    timestamp = arrivesAt + 1;
    expect((await defender.save()).statusCode).toBe(200);
    expect(await stored()).toBeLessThan(before);
    // On a server whose clock is behind, the march is still on its way.
    timestamp = arrivesAt - 1;
    const recalled = await attacker.recall(marchId);
    expect(recalled.statusCode).toBe(409);
    expect(recalled.json().error).toBe("MARCH_NOT_RECALLABLE");

    timestamp = arrivesAt + 3_600_000;
    expect((await attacker.save()).statusCode).toBe(200);
    expect(await stored()).toBe(before);
    const [{ payload }] = await defender.reports();
    expect(payload.result.outcome).toBe("fought");
    expect((await attacker.get()).marches[0].result).toEqual(payload.result);
});

it("refuses a recall that waits for the save of its landing", async () => {
    const [attacker, defender] = [await player(5), await player(1)];
    const { marchId, arrivesAt } = await attacker.attack(defender.id);

    let saving: ReturnType<typeof defender.save> | undefined;
    let recalling: ReturnType<typeof attacker.recall> | undefined;
    await database.db.transaction(async (holder) => {
        // It has taken the attack off the list, and waits to file the report.
        await holder.execute("lock table reports in share mode");
        timestamp = arrivesAt;
        saving = (async () => defender.save())();
        await expectSessions(
            database.db,
            `wait_event_type = 'Lock' and query like 'insert into "reports"%'`,
            1
        );
        timestamp = arrivesAt - 1;
        recalling = (async () => attacker.recall(marchId))();
        await expectSessions(
            database.db,
            `wait_event_type = 'Lock' and query like '%from "bases"%for update'`,
            1
        );
    });

    expect((await saving)?.statusCode).toBe(200);
    expect((await recalling)?.json().error).toBe("MARCH_NOT_RECALLABLE");
    timestamp = arrivesAt;
    expect((await attacker.get()).marches[0].result.outcome).toBe("fought");
});
