import { expect, it } from "vitest";

import { foundBase, grantsFor, parseContentPack } from "../src/index.js";

const files = { resources: [{ id: "wood", defaultStorage: 100 }], buildings: [] };
const grants = { transfers: 1, transferLoad: 10, transferIntake: 20 };
const sources = {
    base: { base: { grants } },
    role: { roles: [{ id: "carrier", grants }] },
    building: {
        buildings: [{ id: "depot", levels: [{ buildSeconds: 0 }, { buildSeconds: 1, grants }] }],
    },
    research: { research: [{ id: "shipping", levels: [{ researchSeconds: 1, grants }] }] },
    perk: { items: [{ id: "permit", effect: { type: "perk", seconds: 10, grants } }] },
};

it("leaves transfers off and both amounts uncapped by default", () => {
    const pack = parseContentPack(files);
    const base = foundBase(
        pack,
        { id: "sender", accountId: "sender", homeWorldId: "world" },
        new Date(0)
    );

    expect(grantsFor(pack, base)).toMatchObject({
        transfers: 0,
        transferLoad: null,
        transferIntake: null,
    });
    expect(pack.base.transferTaxPercent).toBe(0);
    expect(
        parseContentPack({ ...files, base: { grants: { transfers: 0 } } }).base.transferSpeed
    ).toBeUndefined();
});

it.each(Object.entries(sources))(
    "requires speed when %s grants transfers",
    (_source, grantFiles) => {
        expect(() => parseContentPack({ ...files, ...grantFiles })).toThrow("base.transferSpeed");
        const base = { ...("base" in grantFiles ? grantFiles.base : {}), transferSpeed: 2.5 };
        expect(parseContentPack({ ...files, ...grantFiles, base }).base.transferSpeed).toBe(2.5);
    }
);

it("sums transfer grants across active sources, preserving explicit zero caps", () => {
    const pack = parseContentPack({
        ...files,
        ...sources.role,
        ...sources.building,
        ...sources.research,
        base: { grants: { transferLoad: 0, transferIntake: 0 }, transferSpeed: 1 },
    });
    const base = foundBase(
        pack,
        { id: "sender", accountId: "sender", homeWorldId: "world" },
        new Date(0)
    );

    expect(grantsFor(pack, base)).toMatchObject({
        transfers: 0,
        transferLoad: 0,
        transferIntake: 0,
    });
    expect(
        grantsFor(
            pack,
            { ...base, role: "carrier", buildings: { depot: [2] }, research: { shipping: 1 } },
            [grants]
        )
    ).toMatchObject({ transfers: 4, transferLoad: 40, transferIntake: 80 });
});

it.each([
    { transferSpeed: 0 },
    { transferSpeed: -1 },
    { transferTaxPercent: -1 },
    { transferTaxPercent: 101 },
    { grants: { transfers: 0.5 } },
    { grants: { transferLoad: -1 } },
    { grants: { transferIntake: -1 } },
    { grants: { transferIntake: 0.5 } },
])("rejects invalid transfer settings %j", (base) => {
    expect(() => parseContentPack({ ...files, base })).toThrow(
        expect.objectContaining({ code: "INVALID_CONTENT_PACK" })
    );
});

it("accepts negative tax effects and speed effects down to -100 percent", () => {
    const effects = [
        { type: "transferTax", percent: -150 },
        { type: "transferSpeed", percent: -100 },
    ];
    expect(
        parseContentPack({ ...files, roles: [{ id: "carrier", effects }] }).roles[0].effects
    ).toEqual(effects);
    expect(() =>
        parseContentPack({
            ...files,
            roles: [{ id: "carrier", effects: [{ type: "transferSpeed", percent: -101 }] }],
        })
    ).toThrow(expect.objectContaining({ code: "INVALID_CONTENT_PACK" }));
});
