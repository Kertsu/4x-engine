import { expect, it } from "vitest";

import { foundColony, grantsAt, parseContentPack } from "../src/index.js";

const files = { resources: [{ id: "supply", defaultStorage: 100 }], buildings: [] };
const defaults = { avatars: [{ id: "basic", default: true }] };
const now = new Date(0);

it("defaults to a free avatar and disables renames and mottos without profile.json", () => {
    const pack = parseContentPack(files);
    const colony = foundColony(pack, { id: "colony", accountId: "account" }, now);

    expect(pack.profile).toMatchObject({
        avatars: [{ id: "default", default: true }],
        frames: [],
        nameMinLength: 3,
        nameMaxLength: 16,
        renameCooldownSeconds: 0,
        renameCost: { resources: {}, items: {} },
    });
    expect(pack.profile.mottoMaxLength).toBeUndefined();
    expect(grantsAt(pack, colony, now).rename).toBe(0);
});

it.each([
    [{}, "profile.avatars"],
    [{ avatars: [{ id: "basic" }] }, "default avatar"],
    [{ avatars: [...defaults.avatars, { id: "basic" }] }, "duplicate avatar"],
    [{ frames: [{ id: "ring" }, { id: "ring" }] }, "duplicate frame"],
    [{ nameMinLength: 17 }, "nameMaxLength"],
    [{ mottoMaxLength: 0 }, "mottoMaxLength"],
    [{ renameCooldownSeconds: -1 }, "renameCooldownSeconds"],
    [{ bannedNamePatterns: ["["] }, "invalid regular expression"],
    [{ renameCost: { resources: { missing: 1 } } }, "unknown resource"],
    [{ renameCost: { items: { missing: 1 } } }, "unknown item"],
] as const)("rejects invalid profile config %j", (profile, message) => {
    const config = Object.keys(profile).length === 0 ? profile : { ...defaults, ...profile };
    expect(() => parseContentPack({ ...files, profile: config })).toThrow(message);
});

it("enables renaming from any active grant without stacking", () => {
    const pack = parseContentPack({
        ...files,
        buildings: [{ id: "tower", levels: [{ buildSeconds: 0, grants: { rename: 1 } }] }],
        research: [{ id: "letters", levels: [{ researchSeconds: 1, grants: { rename: 1 } }] }],
        roles: [{ id: "writer", grants: { rename: 1 } }],
        items: [{ id: "permit", effect: { type: "perk", seconds: 10, grants: { rename: 1 } } }],
        vip: { levels: [{ points: 0 }, { points: 10, grants: { rename: 1 } }] },
    });
    const colony = foundColony(pack, { id: "colony", accountId: "account" }, now);

    for (const source of [
        { buildings: { tower: 1 } },
        { research: { letters: 1 } },
        { role: "writer" },
        { perks: [{ itemId: "permit", startedAt: now, endsAt: new Date(1) }] },
        { vipPoints: 10 },
    ]) {
        expect(grantsAt(pack, { ...colony, ...source }, now).rename).toBe(1);
    }
    expect(grantsAt(pack, { ...colony, role: "writer" }, now, [{ rename: 1 }]).rename).toBe(1);
    expect(() => parseContentPack({ ...files, colony: { grants: { rename: 2 } } })).toThrow(
        "colony.grants.rename"
    );
});
