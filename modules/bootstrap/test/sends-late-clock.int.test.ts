import { randomUUID } from "node:crypto";
import { readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { addMilliseconds, addSeconds, scoutArrival } from "@4x-engine/core";
import { connect, PgUnitOfWork } from "@4x-engine/persistence";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";

import { allianceOf, foundPlayer } from "./alliance-players.js";
import { copyFixturePack } from "./content-packs.js";
import { createApp } from "./test-app.js";
import { startPostgres } from "./test-database.js";

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

/** How far the clock of the server `ahead` is before that of `behind`. Every walk takes 1 second. */
const APART_SECONDS = 5;
const army = { "unit-a": 3 };

/** The time of the server `behind`. */
let now = new Date("2026-01-01T00:00:00Z");
let postgres: Awaited<ReturnType<typeof startPostgres>> | undefined;
let ahead: FastifyInstance;
let behind: FastifyInstance;
let database: ReturnType<typeof connect>;
let transactions: PgUnitOfWork;

beforeAll(async () => {
    postgres = await startPostgres();
    const databaseUrl = await postgres.createDatabase();
    const directory = await copyFixturePack();
    const edit = async (file: string, changes: object) => {
        const path = join(directory, file);
        const settings = JSON.parse(await readFile(path, "utf8"));
        await writeFile(path, JSON.stringify({ ...settings, ...changes }));
    };
    try {
        await edit("base.json", {
            allianceCooldownSeconds: undefined,
            rallyWaitSeconds: [1],
            scoutSpeed: 360_000,
            transferSpeed: 360_000,
            grants: { marches: 2, garrisonCapacity: 5, transfers: 2, scouts: 2, scoutDetail: 1 },
        });
        await edit("map.json", { width: 40, height: 40, secondsPerTile: 0.01 });
        const serverWith = (clock: { now: () => Date }) =>
            createApp({ databaseUrl, contentPackDir: directory, authSecret: "test", clock });
        behind = await serverWith({ now: () => now });
        ahead = await serverWith({ now: () => addSeconds(now, APART_SECONDS) });
    } finally {
        await rm(directory, { recursive: true, force: true });
    }
    database = connect(databaseUrl);
    transactions = new PgUnitOfWork(database.db);
}, 120_000);

afterAll(async () => {
    await database?.close();
    await ahead?.close();
    await behind?.close();
    await postgres?.stop();
});

// Past all that the test before did, by either clock.
beforeEach(() => {
    now = addSeconds(now, 3600);
});

async function player(units = 10) {
    const founded = await foundPlayer(behind);
    const { id, headers } = founded;
    await transactions.run(async ({ bases }) => {
        const base = (await bases.findByIdForUpdate(id))!;
        await bases.update({ ...base, units: { "unit-a": units } });
    });
    const request = (on: FastifyInstance, method: "GET" | "POST" | "PUT", path: string) => {
        return async (payload?: object) => {
            const response = await on.inject({
                method,
                url: `/bases/${id}${path}`,
                headers,
                payload,
            });
            expect([200, 201], response.body).toContain(response.statusCode);
            return response.json();
        };
    };

    return {
        ...founded,
        get: (path = "", on = behind) => request(on, "GET", path)(),
        call: (path: string, payload?: object, on = behind) => request(on, "POST", path)(payload),
        /** Settles the base and saves it. */
        save: (on = behind) =>
            request(on, "PUT", "/formations/0")({ army: {}, defends: false }) as Promise<unknown>,
        stored: async () => (await transactions.run(({ bases }) => bases.findById(id)))!,
    };
}

type Player = Awaited<ReturnType<typeof player>>;

/** Two players, the second saved by the server ahead, so later than the one behind says it is. */
async function savedAhead({ allied }: { allied: boolean }) {
    const [sender, target] = [await player(), await player()];
    await allianceOf(sender, ...(allied ? [target] : []));
    await target.save(ahead);
    const savedTo = (await target.stored()).resourcesAt;
    expect(savedTo).toEqual(addSeconds(now, APART_SECONDS));

    return { sender, target, savedTo };
}

const rowOf = {
    march: async (sender: Player) => (await sender.stored()).marches[0],
    reinforcement: async (sender: Player) => (await sender.stored()).reinforcements[0],
    scout: async (sender: Player) => {
        const [{ id }] = (await sender.get("/scouts")).scouts;
        return (await transactions.run(({ scouts }) => scouts.findById(id)))!;
    },
};

type Send = {
    allied: boolean;
    path: string;
    order: (targetId: string) => object;
    /** As it was saved. */
    sent: (sender: Player) => Promise<{ id: string; startedAt: Date; arrivesAt: Date }>;
};

const RECALLABLE: Array<[string, Send]> = [
    [
        "attack",
        {
            allied: false,
            path: "/marches",
            order: (baseId) => ({ baseId, army }),
            sent: rowOf.march,
        },
    ],
    [
        "rally",
        {
            allied: false,
            path: "/rallies",
            order: (baseId) => ({ baseId, army, waitSeconds: 1 }),
            sent: rowOf.march,
        },
    ],
    [
        "reinforcement",
        {
            allied: true,
            path: "/reinforcements",
            order: (baseId) => ({ baseId, army }),
            sent: rowOf.reinforcement,
        },
    ],
    [
        "scout",
        { allied: false, path: "/scouts", order: (baseId) => ({ baseId }), sent: rowOf.scout },
    ],
];

const SENDS: Array<[string, Send]> = [
    ...RECALLABLE,
    [
        "transfer",
        {
            allied: true,
            path: "/transfers",
            order: (toBaseId) => ({ toBaseId, resources: { beta: 20 } }),
            sent: async (sender) => {
                const [{ id, sentAt, arrivesAt }] = (await sender.get("/transfers")).transfers;
                return { id, startedAt: new Date(sentAt), arrivesAt: new Date(arrivesAt) };
            },
        },
    ],
];

it.each(SENDS)("sends a %s that arrives after its target's last save", async (_name, kind) => {
    const { sender, target, savedTo } = await savedAhead(kind);

    await sender.call(kind.path, kind.order(target.id));

    const trip = await kind.sent(sender);
    expect(trip.arrivesAt > savedTo).toBe(true);
    expect(trip.startedAt).toEqual(savedTo);
});

// A transfer isn't among them: it reads only its receiver's place.
it.each(RECALLABLE)(
    "sends a %s to a base whose own attack lands before the send counts",
    async (_name, kind) => {
        const [sender, target, victim] = [await player(), await player(), await player(0)];
        await allianceOf(sender, ...(kind.allied ? [target] : []));
        await sender.save(ahead);
        // It is there and home again within the seconds that the clocks are apart.
        await target.call("/marches", { baseId: victim.id, army });

        await sender.call(kind.path, kind.order(target.id));

        // Nobody is read past it, so it has landed first.
        expect((await target.stored()).marches).toMatchObject([
            { result: { outcome: "fought" }, returned: false },
        ]);
        expect(await victim.reports("base.attacked")).toHaveLength(1);
    }
);

it("sends troops to a host with the fight that is due there before they start", async () => {
    const [host, fallen, sender] = [await player(0), await player(), await player()];
    const attacker = await player();
    await allianceOf(host, fallen, sender);
    await fallen.call("/reinforcements", { baseId: host.id, army });
    now = addSeconds(now, 60);
    await sender.save(ahead);
    await attacker.call("/marches", { baseId: host.id, army: { "unit-a": 10 } });

    // There is no room beside the troops that fall in it.
    await sender.call("/reinforcements", { baseId: host.id, army });

    expect(await fallen.reports("garrison.fought")).toMatchObject([
        { payload: { lost: { "unit-a": 3 } } },
    ]);
    expect((await sender.stored()).reinforcements).toHaveLength(1);
});

it.each(RECALLABLE)("recalls a %s right after it was sent", async (_name, kind) => {
    const { sender, target } = await savedAhead(kind);
    await sender.call(kind.path, kind.order(target.id));
    const trip = await kind.sent(sender);

    now = addMilliseconds(now, 1);
    await sender.call(`${kind.path}/${trip.id}/recall`);

    // They hadn't walked yet, so they are home at once.
    expect((await sender.stored()).units).toEqual({ "unit-a": 10 });
    now = addSeconds(now, 60);
    await sender.save();
    expect((await sender.stored()).units).toEqual({ "unit-a": 10 });
    await target.save();
    expect(await target.reports("base.attacked")).toEqual([]);
    expect(await target.reports("base.scouted")).toEqual([]);
});

it("recalls a march without beating a spawn that another player has beaten", async () => {
    const [first, sender, target] = [await player(), await player(), await player()];
    await sender.save(ahead);
    await sender.call("/marches", { baseId: target.id, army });
    const [attack] = (await sender.stored()).marches;
    // Both land before the sender's last save, the other player's first.
    await first.call("/marches", { spawnId: "spawn-1", army: { "unit-a": 5 } });
    now = addMilliseconds(now, 10);
    await sender.call("/marches", { spawnId: "spawn-1", army });

    await sender.call(`/marches/${attack.id}/recall`);

    now = addSeconds(now, 60);
    await sender.save();
    await first.save();
    expect(await first.reports("march.fought")).toHaveLength(1);
    expect(await sender.reports("march.no-target")).toHaveLength(1);
    expect(await sender.reports("march.fought")).toEqual([]);
});

it("joins again after a march that is home before the join counts", async () => {
    const [leader, member, target] = [await player(), await player(), await player(0)];
    const allianceId = await allianceOf(leader, member);
    await leader.send("PATCH", "/join-settings", {
        joinPolicy: "open",
        requirements: { minPower: 1 },
    });
    // It is there and home again before the end of the stint, which the server ahead dates.
    await member.call("/marches", { baseId: target.id, army });
    expect((await member.send("POST", "/leave", undefined, ahead)).statusCode).toBe(200);

    const refused = await member.post("/join", { allianceId });

    // No unit of the pack has power.
    expect(refused.json().error).toBe("REQUIREMENTS_NOT_MET");
});

it("lands a late clock's scout and transfer for both sides", async () => {
    const { sender, target } = await savedAhead({ allied: true });
    const stranger = await player();
    await stranger.call("/scouts", { baseId: target.id });
    await sender.call("/transfers", { toBaseId: target.id, resources: { beta: 20 } });

    now = addSeconds(now, 60);

    expect(await stranger.reports("scout.report")).toHaveLength(1);
    expect(await target.reports("base.scouted")).toHaveLength(1);
    expect(await sender.reports("transfer.sent")).toHaveLength(1);
    expect(await target.reports("transfer.received")).toHaveLength(1);
});

it("lands a scout that arrives before its target's last save", async () => {
    // No send makes one, as each counts from what is saved. It would hold up everybody it involves.
    const { sender, target, savedTo } = await savedAhead({ allied: false });
    const scout = {
        id: randomUUID(),
        senderBaseId: sender.id,
        targetBaseId: target.id,
        startedAt: now,
        arrivesAt: addSeconds(now, 1),
        returnsAt: addSeconds(now, 2),
        recalledAt: null,
    };
    await transactions.run(async ({ arrivals, bases, scouts }) => {
        await bases.lockByIds([sender.id, target.id]);
        await scouts.insert(scout);
        await arrivals.add(scoutArrival(scout));
    });
    expect(scout.arrivesAt < savedTo).toBe(true);

    now = addSeconds(now, 60);
    await sender.get();
    await target.save();
    expect(await sender.reports("scout.report")).toMatchObject([{ id: scout.id }]);

    now = addSeconds(now, 60);
    await sender.save();
    expect(await sender.reports("scout.report")).toHaveLength(1);
});

it("lets no troops leave a host before a fight that is saved", async () => {
    const [sender, host, attacker] = [await player(), await player(0), await player()];
    await allianceOf(sender, host);
    await sender.call("/reinforcements", { baseId: host.id, army });
    now = addSeconds(now, 60);
    await attacker.call("/marches", { baseId: host.id, army: { "unit-a": 1 } });
    // It lands in a second: the server ahead has saved the fight, and here it is still to come.
    await host.save(ahead);
    const [{ id }] = (await sender.stored()).reinforcements;
    const deployment = async () =>
        (await transactions.run((each) => each.reinforcements.findById(id)))!;
    const [fight] = (await deployment()).defences;
    expect(fight.at > now).toBe(true);

    await sender.call(`/reinforcements/${id}/recall`);

    expect((await deployment()).recall!.at > fight.at).toBe(true);
    now = addSeconds(now, 60);
    await sender.save();
    expect(await sender.reports("garrison.fought")).toHaveLength(1);
});

it("reports a fight at a host to an ally that was saved past its landing before", async () => {
    const [ally, host, attacker] = [await player(), await player(0), await player()];
    await allianceOf(ally, host);
    await ally.call("/reinforcements", { baseId: host.id, army });
    now = addSeconds(now, 60);
    await host.save();
    await ally.save(ahead);
    // Neither the attacker nor the host is saved by the server ahead, so it lands before the ally's
    // last save.
    await attacker.call("/marches", { baseId: host.id, army: { "unit-a": 1 } });
    const { arrivesAt } = (await attacker.stored()).marches[0];
    expect(arrivesAt < (await ally.stored()).resourcesAt).toBe(true);

    now = addSeconds(now, 60);
    await host.save();
    await ally.save();

    expect(await host.reports("base.attacked")).toHaveLength(1);
    expect(await ally.reports("garrison.fought")).toHaveLength(1);
});

it("counts troops that a clock ahead sent for the host's garrison at once", async () => {
    const [first, second, host] = [await player(), await player(), await player()];
    await allianceOf(host, first, second);
    await first.call("/reinforcements", { baseId: host.id, army }, ahead);

    expect((await host.get()).garrison).toMatchObject([{ baseId: first.id, status: "travelling" }]);
    const refused = await behind.inject({
        method: "POST",
        url: `/bases/${second.id}/reinforcements`,
        headers: second.headers,
        payload: { baseId: host.id, army },
    });
    expect(refused.json().error).toBe("GARRISON_FULL");
});

it("brings a hunt home before the next one that counts from a later fight at the spawn", async () => {
    const [hunter, rival] = [await player(), await player()];
    await rival.call("/marches", { spawnId: "spawn-1", army }, ahead);
    const fight = (await rival.stored()).marches[0].arrivesAt;
    now = addSeconds(now, 1);
    await rival.save(ahead);
    // There and back before that fight, and nobody has looked.
    await hunter.call("/marches", { spawnId: "spawn-2", army });
    expect((await hunter.stored()).marches[0].returnsAt < fight).toBe(true);

    await hunter.call("/marches", { spawnId: "spawn-1", army });

    const [home, next] = (await hunter.stored()).marches;
    expect(home).toMatchObject({ result: { outcome: "fought" }, returned: true });
    expect(next.startedAt).toEqual(fight);
});
