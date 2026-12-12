import { readFileSync } from "node:fs";

import { expect, it } from "vitest";

import {
    foundColony,
    parseContentPack,
    recallReinforcement,
    reinforcementStatusAt,
    settle,
    startGather,
    startReinforcement,
    sumGrants,
} from "../src/index.js";

const directory = new URL("../../../content/fixture/", import.meta.url);
const load = (file: string) => JSON.parse(readFileSync(new URL(file, directory), "utf8"));
const files = {
    resources: load("resources.json"),
    buildings: load("buildings.json"),
    units: load("units.json"),
    items: load("items.json"),
    map: load("map.json"),
    encounters: load("encounters.json"),
};
const pack = parseContentPack(files);
const epoch = Date.parse("2026-01-01T00:00:00Z");
const at = (seconds: number) => new Date(epoch + seconds * 1000);
const army = { "unit-a": 10 };
const colony = (id: string, y: number) => ({
    ...foundColony(pack, { id, accountId: id }, at(0)),
    position: { x: 10, y },
    units: { "unit-a": 30 },
});

it("rejects self and non-allies and applies the sender's march rules", () => {
    const capped = parseContentPack({ ...files, colony: { grants: { marches: 1, marchSize: 5 } } });
    const order = { id: "march", host, allied: true };
    const gathering = startGather(pack, sender, { id: "gather", nodeId: "node-1" }, army, at(0));
    expect(() => startReinforcement(pack, sender, { ...order, host: sender }, army, at(0))).toThrow(
        expect.objectContaining({ code: "UNKNOWN_COLONY" })
    );
    expect(() =>
        startReinforcement(pack, sender, { ...order, allied: false }, army, at(0))
    ).toThrow(expect.objectContaining({ code: "NOT_ALLIED" }));
    expect(() => startReinforcement(capped, sender, order, army, at(0))).toThrow(
        expect.objectContaining({ code: "MARCH_SIZE_EXCEEDED" })
    );
    expect(() => startReinforcement(pack, gathering, order, army, at(0))).toThrow(
        expect.objectContaining({ code: "MARCH_LIMIT_REACHED" })
    );
});

it("counts travelling and stationed troops, and releases capacity and the pair at recall", () => {
    const capped = parseContentPack({
        ...files,
        colony: { grants: { marches: 2, garrisonCapacity: 20 } },
    });
    const other = colony("other", 3);
    const third = colony("third", 2);
    const order = { id: "first", host, allied: true };
    const { colony: sent, reinforcement: first } = startReinforcement(
        capped,
        sender,
        order,
        army,
        at(0)
    );
    const { reinforcement: second } = startReinforcement(
        capped,
        other,
        { ...order, id: "second" },
        army,
        at(50)
    );
    const filled = { ...host, reinforcements: [first, second] };
    expect(() =>
        startReinforcement(capped, sent, { ...order, host: filled }, army, at(60))
    ).toThrow(expect.objectContaining({ code: "ALREADY_REINFORCING" }));
    expect(() =>
        startReinforcement(capped, third, { ...order, host: filled }, army, at(60))
    ).toThrow(expect.objectContaining({ code: "GARRISON_FULL" }));
    const recalled = recallReinforcement(first, at(60));
    const returning = { ...sent, reinforcements: [recalled] };
    const freed = { ...host, reinforcements: [recalled, second] };
    expect(
        startReinforcement(capped, returning, { ...order, id: "retry", host: freed }, army, at(60))
            .colony.units
    ).toEqual({ "unit-a": 10 });
});

it("sums garrison grants, distinguishing no cap from zero", () => {
    expect(sumGrants([]).garrisonCapacity).toBeNull();
    expect(sumGrants([{ garrisonCapacity: 0 }]).garrisonCapacity).toBe(0);
    expect(sumGrants([{ garrisonCapacity: 1 }, { garrisonCapacity: 2 }]).garrisonCapacity).toBe(3);
    const disabled = parseContentPack({
        ...files,
        colony: { grants: { marches: 1, garrisonCapacity: 0 } },
    });
    expect(() =>
        startReinforcement(disabled, sender, { id: "march", host, allied: true }, army, at(0))
    ).toThrow(expect.objectContaining({ code: "GARRISON_FULL" }));
    expect(() =>
        parseContentPack({ ...files, colony: { grants: { garrisonCapacity: -1 } } })
    ).toThrow();
});
const host = colony("host", 10);
const sender = colony("sender", 4);

it("reserves troops, snapshots modifiers and keeps the sender's shield", () => {
    const perks = ["shield-1h", "war-banner"].map((itemId) => ({
        itemId,
        startedAt: at(0),
        endsAt: at(100),
    }));
    const { colony: sent } = startReinforcement(
        pack,
        { ...sender, perks },
        { id: "march", host, allied: true },
        army,
        at(1)
    );

    expect(sent.units).toEqual({ "unit-a": 20 });
    expect(sent.perks).toEqual(perks);
    expect(sent.reinforcements).toEqual([
        expect.objectContaining({
            id: "march",
            senderColonyId: sender.id,
            hostColonyId: host.id,
            army,
            startedAt: at(1),
            arrivesAt: at(61),
            recall: null,
            modifiers: expect.arrayContaining([{ stat: "hp", percent: 100 }]),
        }),
    ]);
});

it.each([
    { recallAt: 12.5, returnsAt: 25, status: "travelling" },
    { recallAt: 60, returnsAt: 120, status: "stationed" },
    { recallAt: 200, returnsAt: 260, status: "stationed" },
])(
    "recalls a $status reinforcement and credits its owner once",
    ({ recallAt, returnsAt, status }) => {
        const { colony: sent, reinforcement: row } = startReinforcement(
            pack,
            sender,
            { id: "march", host, allied: true },
            army,
            at(0)
        );
        expect(reinforcementStatusAt(row, at(recallAt))).toBe(status);
        expect(settle(pack, sent, at(recallAt)).units).toEqual({ "unit-a": 20 });

        const recalled = recallReinforcement(row, at(recallAt));
        expect(recalled.arrivesAt).toEqual(at(60));
        expect(recalled.recall?.returnsAt).toEqual(at(returnsAt));
        expect(reinforcementStatusAt(recalled, at(recallAt))).toBe("returning");
        expect(reinforcementStatusAt(recalled, at(returnsAt))).toBeNull();
        expect(() => recallReinforcement(recalled, at(recallAt))).toThrow(
            expect.objectContaining({ code: "REINFORCEMENT_NOT_RECALLABLE" })
        );

        const returning = { ...sent, reinforcements: [recalled] };
        expect(settle(pack, { ...host, reinforcements: [recalled] }, at(returnsAt)).units).toEqual(
            host.units
        );
        expect(settle(pack, returning, at(returnsAt - 0.001)).units).toEqual({ "unit-a": 20 });
        expect(() =>
            startGather(
                pack,
                returning,
                { id: "gather", nodeId: "node-1" },
                army,
                at(returnsAt - 0.001)
            )
        ).toThrow(expect.objectContaining({ code: "MARCH_LIMIT_REACHED" }));
        const returned = settle(pack, returning, at(returnsAt));
        expect(returned.units).toEqual(sender.units);
        expect(settle(pack, returned, at(returnsAt + 1)).units).toEqual(sender.units);
        expect(
            startGather(pack, returned, { id: "gather", nodeId: "node-1" }, army, at(returnsAt))
                .units
        ).toEqual({ "unit-a": 20 });
    }
);
