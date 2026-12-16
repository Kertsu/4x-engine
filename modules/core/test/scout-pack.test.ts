import { expect, it } from "vitest";

import { colonyEffectPercent, foundColony, grantsAt, parseContentPack } from "../src/index.js";

const files = {
    resources: [
        { id: "wood", defaultStorage: 100 },
        { id: "gems", premium: true },
    ],
    buildings: [],
};
const grants = { scouts: 1, scoutDetail: 2, antiScout: 3 };
const sources = {
    colony: { colony: { grants } },
    role: { roles: [{ id: "lookout", grants }] },
    building: {
        buildings: [{ id: "tower", levels: [{ buildSeconds: 0, grants }] }],
    },
    research: { research: [{ id: "intel", levels: [{ researchSeconds: 1, grants }] }] },
    perk: { items: [{ id: "permit", effect: { type: "perk", seconds: 10, grants } }] },
};
const now = new Date(0);

it("leaves scouting off and free by default", () => {
    const pack = parseContentPack(files);
    const colony = foundColony(pack, { id: "sender", accountId: "sender" }, now);

    expect(grantsAt(pack, colony, now)).toMatchObject({ scouts: 0, scoutDetail: 0, antiScout: 0 });
    expect(pack.colony.scoutCost).toEqual({});
    expect(
        parseContentPack({ ...files, colony: { grants: { scouts: 0, antiScout: 1 } } }).colony
            .scoutSpeed
    ).toBeUndefined();
});

it.each(Object.entries(sources))("requires speed when %s grants scouts", (_source, grantFiles) => {
    expect(() => parseContentPack({ ...files, ...grantFiles })).toThrow("colony.scoutSpeed");
    const colony = { ...("colony" in grantFiles ? grantFiles.colony : {}), scoutSpeed: 2.5 };
    expect(parseContentPack({ ...files, ...grantFiles, colony }).colony.scoutSpeed).toBe(2.5);
});

it("adds scout grants from every active source, including extras", () => {
    const pack = parseContentPack({
        ...files,
        ...sources.role,
        ...sources.building,
        ...sources.research,
        ...sources.perk,
        colony: { scoutSpeed: 1, grants },
    });
    const colony = {
        ...foundColony(pack, { id: "sender", accountId: "sender" }, now),
        role: "lookout",
        buildings: { tower: 1 },
        research: { intel: 1 },
        perks: [{ itemId: "permit", startedAt: now, endsAt: new Date(1) }],
    };

    expect(grantsAt(pack, colony, now, [grants])).toMatchObject({
        scouts: 6,
        scoutDetail: 12,
        antiScout: 18,
    });
});

it.each([
    [{ scoutSpeed: 0 }, "colony.scoutSpeed"],
    [{ grants: { scouts: 0.5 } }, "colony.grants.scouts"],
    [{ grants: { scoutDetail: -1 } }, "colony.grants.scoutDetail"],
    [{ grants: { antiScout: -1 } }, "colony.grants.antiScout"],
    [{ scoutCost: { wood: -1 } }, "colony.scoutCost.wood"],
    [{ scoutCost: { stone: 1 } }, "unknown resource"],
    [{ scoutCost: { gems: 1 } }, "premium resource"],
] as const)("rejects invalid scouting settings %j", (colony, message) => {
    expect(() => parseContentPack({ ...files, colony })).toThrow(message);
});

it("accepts scout speed effects down to -100 percent and adds them by type", () => {
    const pack = parseContentPack({
        ...files,
        roles: [
            {
                id: "lookout",
                effects: [
                    { type: "scoutSpeed", percent: -100 },
                    { type: "scoutSpeed", percent: 20 },
                    { type: "transferSpeed", percent: 50 },
                ],
            },
        ],
    });
    expect(colonyEffectPercent(pack, { role: "lookout", vipPoints: 0 }, "scoutSpeed")).toBe(-80);
    expect(() =>
        parseContentPack({
            ...files,
            roles: [{ id: "lookout", effects: [{ type: "scoutSpeed", percent: -101 }] }],
        })
    ).toThrow(expect.objectContaining({ code: "INVALID_CONTENT_PACK" }));
});
