import { rm } from "node:fs/promises";

import {
    DomainEventBus,
    type AllianceDisbanded,
    type DomainEventListener,
    type DomainEventType,
} from "@4x-engine/application";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";

import { createAccount } from "./accounts.js";
import { createPack } from "./content-packs.js";
import { createApp } from "./test-app.js";
import { startPostgres } from "./test-database.js";

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

let postgres: Awaited<ReturnType<typeof startPostgres>>;
let app: FastifyInstance;
/** Each event the listener got, with whether its alliance was still there to be read. */
let heard: Array<{ payload: AllianceDisbanded; found: boolean }>;
/** A bus that keeps the type of every listener added to it. */
class CountingBus extends DomainEventBus {
    readonly types: Array<DomainEventType> = [];

    override listen<Type extends DomainEventType>(
        type: Type,
        listener: DomainEventListener<Type>
    ): void {
        this.types.push(type);
        super.listen(type, listener);
    }
}
const bus = new CountingBus(() => {});
bus.listen("alliance.disbanded", async ({ payload }, { repositories }) => {
    heard.push({
        payload,
        found: (await repositories.alliances.findById(payload.allianceId)) !== null,
    });
});

beforeAll(async () => {
    // From here on, only the app adds listeners.
    bus.types.length = 0;
    postgres = await startPostgres();
    const directory = await createPack({
        resources: [{ id: "supply", starting: 20, defaultStorage: 100 }],
        buildings: [],
        base: { allianceRanks: [{ id: "member" }] },
    });
    try {
        app = await createApp({
            databaseUrl: await postgres.createDatabase(),
            contentPackDir: directory,
            authSecret: "test",
            domainEvents: bus,
        });
    } finally {
        await rm(directory, { recursive: true, force: true });
    }
}, 120_000);

afterAll(async () => {
    await app?.close();
    await postgres?.stop();
});

beforeEach(() => {
    heard = [];
});

it("has the app's listeners on the bus once, also with the loops' own services", () => {
    expect(bus.types.filter((type) => type === "alliance.disbanded")).toHaveLength(1);
});

async function player() {
    const { headers } = await createAccount(app);
    const { id } = (await app.inject({ method: "POST", url: "/bases", headers })).json<{
        id: string;
    }>();
    return {
        id,
        post: (path: string, payload?: object) =>
            app.inject({
                method: "POST",
                url: `/bases/${id}/alliance${path}`,
                headers,
                ...(payload ? { payload } : {}),
            }),
    };
}

/** An alliance of `leader` and the `others`, all admitted. */
async function allianceOf(
    leader: Awaited<ReturnType<typeof player>>,
    ...others: Array<typeof leader>
) {
    const created = await leader.post("", { name: `A ${crypto.randomUUID().slice(0, 8)}` });
    const { id } = created.json<{ id: string }>();
    for (const other of others) {
        expect((await other.post("/request", { allianceId: id })).statusCode).toBe(200);
        expect((await leader.post("/approve", { baseId: other.id })).statusCode).toBe(200);
    }
    return id;
}

const gone = (allianceId: string, ...memberIds: Array<string>) => ({
    allianceId,
    at: expect.any(Date),
    memberIds,
    approverIds: [memberIds[0]],
    requesterIds: [],
    invitedBaseIds: [],
});

it("tells listeners when the leader disbands, once the alliance is gone", async () => {
    const [leader, member] = [await player(), await player()];
    const allianceId = await allianceOf(leader, member);

    expect((await member.post("/disband")).json().error).toBe("NOT_PERMITTED");
    expect(heard).toEqual([]);
    expect((await leader.post("/disband")).statusCode).toBe(200);

    expect(heard).toEqual([{ payload: gone(allianceId, leader.id, member.id), found: false }]);
});

it("tells listeners when the last member leaves, and not before", async () => {
    const [leader, member, kicked] = [await player(), await player(), await player()];
    const allianceId = await allianceOf(leader, member, kicked);

    expect((await leader.post("/kick", { baseId: kicked.id })).statusCode).toBe(200);
    expect((await member.post("/leave")).statusCode).toBe(200);
    expect(heard).toEqual([]);
    expect((await leader.post("/leave")).statusCode).toBe(200);

    expect(heard).toEqual([{ payload: gone(allianceId, leader.id), found: false }]);
});
