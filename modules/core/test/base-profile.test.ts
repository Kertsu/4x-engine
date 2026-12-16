import { expect, it } from "vitest";

import {
    defaultBaseName,
    findProfileNameProblem,
    foundBase,
    foundingProfileName,
    parseContentPack,
    profileNameCandidate,
    profileUnlocks,
    questStatuses,
    resetBaseProfile,
    updateBaseProfile,
    useItem,
    type ContentPack,
} from "../src/index.js";

const now = new Date(0);
const files = {
    resources: [{ id: "supply", defaultStorage: 100, starting: 10 }],
    buildings: [],
    items: [
        { id: "badge", effect: { type: "unlock", avatar: "badge" } },
        { id: "border", effect: { type: "unlock", frame: "border" } },
    ],
    profile: {
        avatars: [{ id: "basic", default: true }, { id: "badge" }],
        frames: [{ id: "free", default: true }, { id: "border" }],
        mottoMaxLength: 12,
        bannedNamePatterns: ["bad"],
        renameCost: { resources: { supply: 4 }, items: { badge: 1 } },
        renameCooldownSeconds: 10,
    },
};

const founded = (pack: ContentPack) => ({
    ...foundBase(
        pack,
        { id: "abcdefgh-1234", accountId: "account", homeWorldId: "world", name: "Old Name" },
        now
    ),
    items: { badge: 3, border: 1 },
});

it("requires permission only for a changed name", () => {
    const pack = parseContentPack(files);
    const base = founded(pack);

    expect(() => updateBaseProfile(pack, base, { name: "New Name" }, now)).toThrow(
        expect.objectContaining({ code: "RENAME_NOT_ALLOWED" })
    );
    const updated = updateBaseProfile(
        pack,
        base,
        {
            name: "  Old Name ",
            avatar: "basic",
            frame: "free",
            motto: "Hello!",
        },
        now
    );
    expect(updated.profile).toMatchObject({ frame: "free", motto: "Hello!", renamedAt: null });
    expect(updated.resources).toEqual(base.resources);
    expect(updated.items).toEqual(base.items);
});

it("trims a rename, charges both costs, and scores old and new names at the cooldown boundary", () => {
    const pack = parseContentPack({
        ...files,
        base: { grants: { rename: 1 } },
        quests: {
            quests: [
                {
                    id: "rename",
                    reset: "none",
                    steps: [
                        {
                            count: {
                                on: "base.renamed",
                                where: { oldName: "Old Name", newName: "Élan_九-3" },
                                points: 1,
                            },
                            target: 1,
                            reward: { resources: { supply: 1 } },
                        },
                    ],
                },
            ],
        },
    });
    const renamed = updateBaseProfile(pack, founded(pack), { name: " Élan_九-3 " }, now);

    expect(renamed.profile).toMatchObject({ name: "Élan_九-3", renamedAt: now });
    expect(renamed.resources.supply).toBe(6);
    expect(renamed.items.badge).toBe(2);
    expect(questStatuses(pack, renamed, now)[0].steps[0].points).toBe(1);
    expect(() => updateBaseProfile(pack, renamed, { name: "Third" }, new Date(9_999))).toThrow(
        expect.objectContaining({ code: "RENAME_COOLDOWN" })
    );
    const again = updateBaseProfile(pack, renamed, { name: "Third" }, new Date(10_000));
    expect(again.profile.name).toBe("Third");
    expect(again.resources.supply).toBe(2);
    expect(again.items.badge).toBe(1);
    expect(() => updateBaseProfile(pack, again, { name: "Fourth" }, new Date(20_000))).toThrow(
        expect.objectContaining({ code: "INSUFFICIENT_RESOURCES" })
    );
    expect(() =>
        updateBaseProfile(pack, { ...renamed, items: {} }, { name: "Fourth" }, new Date(20_000))
    ).toThrow(expect.objectContaining({ code: "INSUFFICIENT_ITEMS" }));
});

it.each([
    [{ name: "   " }, "INVALID_NAME"],
    [{ name: "AB" }, "INVALID_NAME"],
    [{ name: "A name that is much too long" }, "INVALID_NAME"],
    [{ name: "No!" }, "INVALID_NAME"],
    [{ name: "BaD name" }, "NAME_NOT_ALLOWED"],
    [{ motto: "That is BAD" }, "NAME_NOT_ALLOWED"],
    [{ motto: "Too long as a motto" }, "INVALID_MOTTO"],
    [{ motto: "Null\0byte" }, "INVALID_MOTTO"],
    [{ avatar: "missing" }, "UNKNOWN_COSMETIC"],
    [{ avatar: "badge" }, "COSMETIC_LOCKED"],
    [{ frame: "border" }, "COSMETIC_LOCKED"],
] as const)("rejects invalid or unavailable profile changes %j", (changes, code) => {
    const pack = parseContentPack({ ...files, base: { grants: { rename: 1 } } });
    expect(() => updateBaseProfile(pack, founded(pack), changes, now)).toThrow(
        expect.objectContaining({ code })
    );
});

it("disables motto text unless enabled in the pack", () => {
    const pack = parseContentPack({ resources: files.resources, buildings: [] });
    expect(() => updateBaseProfile(pack, founded(pack), { motto: "Hello" }, now)).toThrow(
        expect.objectContaining({ code: "MOTTO_NOT_ALLOWED" })
    );
});

it("unlocks both cosmetic types permanently without charging again", () => {
    const pack = parseContentPack(files);
    const base = founded(pack);
    expect(profileUnlocks(pack, base.profile)).toEqual({ avatars: ["basic"], frames: ["free"] });
    const avatarUnlocked = useItem(pack, base, "badge", now).base;
    const unlocked = useItem(pack, avatarUnlocked, "border", now).base;
    expect(() => useItem(pack, unlocked, "border", now)).toThrow(
        expect.objectContaining({ code: "ALREADY_UNLOCKED" })
    );
    expect(profileUnlocks(pack, unlocked.profile)).toEqual({
        avatars: ["basic", "badge"],
        frames: ["free", "border"],
    });
    const equipped = updateBaseProfile(pack, unlocked, { avatar: "badge", frame: "border" }, now);
    expect(equipped.profile).toMatchObject({ avatar: "badge", frame: "border" });
    expect(equipped.items).toEqual({ badge: 2, border: 0 });
    expect(updateBaseProfile(pack, equipped, { frame: null }, now).profile.frame).toBeNull();
});

it("rejects unknown unlock ids and effects naming both slots at boot", () => {
    for (const effect of [
        { type: "unlock", avatar: "missing" },
        { type: "unlock", avatar: "badge", frame: "border" },
    ]) {
        expect(() => parseContentPack({ ...files, items: [{ id: "badge", effect }] })).toThrow(
            expect.objectContaining({ code: "INVALID_CONTENT_PACK" })
        );
    }
});

it("resets without granting, charging, or changing cooldown", () => {
    const pack = parseContentPack(files);
    const base = founded(pack);
    const moderated = { ...base, profile: { ...base.profile, motto: "Hello", renamedAt: now } };
    const reset = resetBaseProfile(moderated, new Date(1), {
        reportId: "reset",
        name: "Base-abcdefgh",
    });

    expect(reset.profile).toEqual({ ...moderated.profile, name: "Base-abcdefgh", motto: null });
    expect(reset.items).toEqual(base.items);
    expect(reset.resources).toEqual(base.resources);
    expect(reset.reports).toMatchObject([{ id: "reset", type: "base.profile.reset", read: false }]);
});

const id = "0123abcd-4567-89ef-0123-456789abcdef";
const rulesOf = (profile: object) =>
    parseContentPack({ ...files, profile: { ...files.profile, ...profile } }).profile;
const candidateIn = (profile: object, name: string, attempt: number) =>
    profileNameCandidate(rulesOf(profile), { name, baseId: id, attempt });

it.each([
    ["🏰 Castle", "an emoji"],
    ["me@home", "an @"],
    ["A label much too long", "too many code points"],
    ["Ab", "too few code points"],
    ["   ", "a blank label"],
    ["a bad label", "a banned pattern"],
])("founds with the fallback name for %j (%s)", (label) => {
    expect(foundingProfileName(rulesOf({}), id, label)).toBe("Base-0123abcd");
});

it("founds with a trimmed label a player rename would accept", () => {
    expect(foundingProfileName(rulesOf({}), id, "  Élan_九-3 ")).toBe("Élan_九-3");
    expect(foundingProfileName(rulesOf({}), id, "Sixteen chars ok")).toBe("Sixteen chars ok");
});

it("fits the fallback name to a small nameMaxLength and avoids a banned id prefix", () => {
    expect(defaultBaseName(rulesOf({ nameMinLength: 1, nameMaxLength: 6 }), id)).toBe("Base-0");
    expect(defaultBaseName(rulesOf({ nameMaxLength: 9 }), id)).toBe("Base-0123");
    expect(defaultBaseName(rulesOf({ bannedNamePatterns: ["3ab"] }), id)).toBe("Base-0123a");
    const shortest = { nameMinLength: 6, bannedNamePatterns: ["0\\d"] };
    expect(defaultBaseName(rulesOf(shortest), id)).toBe("Base-0");
});

it("suffixes a clash with a space and the attempt, cutting the name to fit", () => {
    const rules = rulesOf({});
    const candidate = (name: string, attempt: number) =>
        profileNameCandidate(rules, { name, baseId: id, attempt }).name;

    expect(candidate("North", 1)).toBe("North");
    expect(candidate("North", 2)).toBe("North 2");
    expect(candidate("Sixteen chars ok", 2)).toBe("Sixteen chars 2");
    expect(candidate("Sixteen chars ok", 10)).toBe("Sixteen chars 10");
    expect(candidate("Sixteen chars ok", 100)).toBe("Sixteen char 100");
    expect(candidate("Abcdefghijklm op", 2)).toBe("Abcdefghijklm 2");
    const syllable = "\u1100\u1161"; // one visible character, two code points
    expect(candidate(`Abcdefghijklm${syllable}`, 2)).toBe("Abcdefghijklm 2");
    for (const attempt of [2, 9, 10, 99, 100, 9999]) {
        const name = candidate("Sixteen chars ok", attempt);
        expect(name).toMatch(new RegExp(`\\S ${attempt}$`, "u"));
        expect(findProfileNameProblem(rules, name)).toBeNull();
    }
});

it("cuts a clashing name shorter, or uses the fallback, until a rename would accept it", () => {
    const bad = { nameMaxLength: 7, bannedNamePatterns: ["\\bbad\\b"] };
    expect(candidateIn(bad, "Badgers", 100)).toEqual({ name: "Ba 100", attempt: 100 });
    const tight = { nameMinLength: 6, nameMaxLength: 6 };
    expect(candidateIn(tight, "Abc  d", 2)).toEqual({ name: "Base 2", attempt: 2 });
    const fallbackCut = { bannedNamePatterns: ["^w.*\\d$", "d 2$"] };
    expect(candidateIn(fallbackCut, "Word", 2)).toEqual({ name: "Base-0123abc 2", attempt: 2 });
});

it("skips an attempt without a name a rename would accept", () => {
    const banned69 = { bannedNamePatterns: ["69"] };
    expect(candidateIn(banned69, "Player", 68)).toEqual({ name: "Player 68", attempt: 68 });
    expect(candidateIn(banned69, "Player", 69)).toEqual({ name: "Player 70", attempt: 70 });
    const tight = { ...banned69, nameMinLength: 6, nameMaxLength: 6 };
    expect(candidateIn(tight, "Base-0", 69)).toEqual({ name: "Bas 70", attempt: 70 });
});

it("fails with CONFLICT after a thousand skipped attempts or once the suffix leaves no room", () => {
    // Pack loading refuses these patterns; the limit still guards against ones it can't foresee.
    const banning = (pattern: RegExp) => ({ ...rulesOf({}), bannedNamePatterns: [pattern] });
    const upTo1000 = banning(/ ([2-9]|[1-9]\d|[1-9]\d\d|1000)$/u);
    const upTo1001 = banning(/ ([2-9]|[1-9]\d|[1-9]\d\d|100[01])$/u);
    expect(profileNameCandidate(upTo1000, { name: "Player", baseId: id, attempt: 2 })).toEqual({
        name: "Player 1001",
        attempt: 1001,
    });
    expect(() =>
        profileNameCandidate(upTo1001, { name: "Player", baseId: id, attempt: 2 })
    ).toThrow(expect.objectContaining({ code: "CONFLICT" }));

    // A pack banning `\d{4}` boots; the 1000th base wanting one name gets no number left.
    const fourDigits = rulesOf({ bannedNamePatterns: ["\\d{4}"] });
    expect(profileNameCandidate(fourDigits, { name: "Player", baseId: id, attempt: 999 })).toEqual({
        name: "Player 999",
        attempt: 999,
    });
    expect(() =>
        profileNameCandidate(fourDigits, { name: "Player", baseId: id, attempt: 1000 })
    ).toThrow(expect.objectContaining({ code: "CONFLICT" }));

    const small = rulesOf({ nameMinLength: 3, nameMaxLength: 6 });
    expect(profileNameCandidate(small, { name: "Base-0", baseId: id, attempt: 9999 })).toEqual({
        name: "B 9999",
        attempt: 9999,
    });
    expect(() =>
        profileNameCandidate(small, { name: "Base-0", baseId: id, attempt: 10_000 })
    ).toThrow(expect.objectContaining({ code: "CONFLICT" }));
});

it("fits the fallback name of a reset to a small nameMaxLength, suffixed on a clash", () => {
    const rules = rulesOf({ nameMaxLength: 8 });
    const name = defaultBaseName(rules, id);

    expect(name).toBe("Base-012");
    expect(profileNameCandidate(rules, { name, baseId: id, attempt: 2 }).name).toBe("Base-0 2");
});
