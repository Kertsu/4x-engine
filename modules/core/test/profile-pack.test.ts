import { expect, it } from "vitest";

import { foundBase, grantsAt, parseContentPack } from "../src/index.js";

const files = { resources: [{ id: "supply", defaultStorage: 100 }], buildings: [] };
const defaults = { avatars: [{ id: "basic", default: true }] };
const now = new Date(0);

it("defaults to a free avatar and disables renames and mottos without profile.json", () => {
    const pack = parseContentPack(files);
    const base = foundBase(pack, { id: "base", accountId: "account", homeWorldId: "world" }, now);

    expect(pack.profile).toMatchObject({
        avatars: [{ id: "default", default: true }],
        frames: [],
        nameMinLength: 3,
        nameMaxLength: 16,
        renameCooldownSeconds: 0,
        renameCost: { resources: {}, items: {} },
    });
    expect(pack.profile.mottoMaxLength).toBeUndefined();
    expect(grantsAt(pack, base, now).rename).toBe(0);
});

it.each([
    [{}, "profile.avatars"],
    [{ avatars: [{ id: "basic" }] }, "default avatar"],
    [{ avatars: [...defaults.avatars, { id: "basic" }] }, "duplicate avatar"],
    [{ frames: [{ id: "ring" }, { id: "ring" }] }, "duplicate frame"],
    [{ nameMinLength: 7 }, 'must be at most 6, the length of "Base-" and one id character'],
    [{ nameMinLength: 7, nameMaxLength: 6 }, "nameMinLength"],
    [{ mottoMaxLength: 0 }, "mottoMaxLength"],
    [{ renameCooldownSeconds: -1 }, "renameCooldownSeconds"],
    [{ bannedNamePatterns: ["["] }, "invalid regular expression"],
    [{ nameMinLength: 1, nameMaxLength: 4 }, "must be at least 6"],
    [{ bannedNamePatterns: ["^base"] }, "the shortest fallback names"],
    [{ bannedNamePatterns: ["^base-\\w"] }, "the shortest fallback names"],
    [{ bannedNamePatterns: ["e-f$"] }, "the shortest fallback names"],
    [{ bannedNamePatterns: ["\\s\\d"] }, 'one-digit number (2 to 9) for "Base-0"'],
    [{ bannedNamePatterns: ["\\d\\d"] }, 'two-digit number (10 to 99) for "Base-0"'],
    [{ bannedNamePatterns: ["[0-9]{2,}"] }, "two-digit number (10 to 99)"],
    [{ bannedNamePatterns: ["\\d{3}"] }, "three-digit number (100 to 999)"],
    [{ nameMaxLength: 6, bannedNamePatterns: ["^[a-z]+ \\d+$"] }, "one-digit number (2 to 9)"],
    [
        { nameMinLength: 6, nameMaxLength: 6, bannedNamePatterns: ["s \\d\\d"] },
        'two-digit number (10 to 99) for "Base-0"',
    ],
    [{ renameCost: { resources: { missing: 1 } } }, "unknown resource"],
    [{ renameCost: { items: { missing: 1 } } }, "unknown item"],
    [{ levelBuildingId: "missing" }, 'unknown building "missing"'],
] as const)("rejects invalid profile config %j", (profile, message) => {
    const config = Object.keys(profile).length === 0 ? profile : { ...defaults, ...profile };
    expect(() => parseContentPack({ ...files, profile: config })).toThrow(message);
});

it.each([
    { nameMinLength: 1, nameMaxLength: 6 },
    { nameMinLength: 6, nameMaxLength: 6 },
    { nameMinLength: 6, nameMaxLength: 16 },
    // Shorter cuts ("Ba 10") are long enough here, unlike at nameMinLength 6.
    { nameMinLength: 3, nameMaxLength: 6, bannedNamePatterns: ["s \\d\\d"] },
])("accepts name limits that fit the shortest fallback name: %j", (limits) => {
    const { profile } = parseContentPack({ ...files, profile: { ...defaults, ...limits } });
    expect(profile.nameMinLength).toBe(limits.nameMinLength);
    expect(profile.nameMaxLength).toBe(limits.nameMaxLength);
});

it("accepts banned patterns that leave the fallback names and their suffixes allowed", () => {
    for (const pattern of ["-$", "^base-$", "69", "88", "420", "666", "1488", "\\d{4}", "d 2$"]) {
        const profile = { ...defaults, bannedNamePatterns: [pattern] };
        expect(parseContentPack({ ...files, profile }).profile.bannedNamePatterns).toHaveLength(1);
    }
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
    const base = foundBase(pack, { id: "base", accountId: "account", homeWorldId: "world" }, now);

    for (const source of [
        { buildings: { tower: [1] } },
        { research: { letters: 1 } },
        { role: "writer" },
        { perks: [{ itemId: "permit", startedAt: now, endsAt: new Date(1) }] },
        { vipPoints: 10 },
    ]) {
        expect(grantsAt(pack, { ...base, ...source }, now).rename).toBe(1);
    }
    expect(grantsAt(pack, { ...base, role: "writer" }, now, [{ rename: 1 }]).rename).toBe(1);
    expect(() => parseContentPack({ ...files, base: { grants: { rename: 2 } } })).toThrow(
        "base.grants.rename"
    );
});
