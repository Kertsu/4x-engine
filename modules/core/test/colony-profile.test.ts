import { expect, it } from "vitest";

import {
    foundColony,
    parseContentPack,
    profileUnlocks,
    questStatuses,
    resetColonyProfile,
    updateColonyProfile,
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
    ...foundColony(pack, { id: "abcdefgh-1234", accountId: "account", name: "Old Name" }, now),
    items: { badge: 3, border: 1 },
});

it("requires permission only for a changed name", () => {
    const pack = parseContentPack(files);
    const colony = founded(pack);

    expect(() => updateColonyProfile(pack, colony, { name: "New Name" }, now)).toThrow(
        expect.objectContaining({ code: "RENAME_NOT_ALLOWED" })
    );
    const updated = updateColonyProfile(
        pack,
        colony,
        {
            name: "  Old Name ",
            avatar: "basic",
            frame: "free",
            motto: "Hello!",
        },
        now
    );
    expect(updated.profile).toMatchObject({ frame: "free", motto: "Hello!", renamedAt: null });
    expect(updated.resources).toEqual(colony.resources);
    expect(updated.items).toEqual(colony.items);
});

it("trims a rename, charges both costs, and scores old and new names at the cooldown boundary", () => {
    const pack = parseContentPack({
        ...files,
        colony: { grants: { rename: 1 } },
        quests: {
            quests: [
                {
                    id: "rename",
                    reset: "none",
                    steps: [
                        {
                            count: {
                                on: "colony.renamed",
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
    const renamed = updateColonyProfile(pack, founded(pack), { name: " Élan_九-3 " }, now);

    expect(renamed.profile).toMatchObject({ name: "Élan_九-3", renamedAt: now });
    expect(renamed.resources.supply).toBe(6);
    expect(renamed.items.badge).toBe(2);
    expect(questStatuses(pack, renamed, now)[0].steps[0].points).toBe(1);
    expect(() => updateColonyProfile(pack, renamed, { name: "Third" }, new Date(9_999))).toThrow(
        expect.objectContaining({ code: "RENAME_COOLDOWN" })
    );
    const again = updateColonyProfile(pack, renamed, { name: "Third" }, new Date(10_000));
    expect(again.profile.name).toBe("Third");
    expect(again.resources.supply).toBe(2);
    expect(again.items.badge).toBe(1);
    expect(() => updateColonyProfile(pack, again, { name: "Fourth" }, new Date(20_000))).toThrow(
        expect.objectContaining({ code: "INSUFFICIENT_RESOURCES" })
    );
    expect(() =>
        updateColonyProfile(pack, { ...renamed, items: {} }, { name: "Fourth" }, new Date(20_000))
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
    const pack = parseContentPack({ ...files, colony: { grants: { rename: 1 } } });
    expect(() => updateColonyProfile(pack, founded(pack), changes, now)).toThrow(
        expect.objectContaining({ code })
    );
});

it("disables motto text unless enabled in the pack", () => {
    const pack = parseContentPack({ resources: files.resources, buildings: [] });
    expect(() => updateColonyProfile(pack, founded(pack), { motto: "Hello" }, now)).toThrow(
        expect.objectContaining({ code: "MOTTO_NOT_ALLOWED" })
    );
});

it("unlocks both cosmetic types permanently without charging again", () => {
    const pack = parseContentPack(files);
    const colony = founded(pack);
    expect(profileUnlocks(pack, colony.profile)).toEqual({ avatars: ["basic"], frames: ["free"] });
    const avatarUnlocked = useItem(pack, colony, "badge", now);
    const unlocked = useItem(pack, avatarUnlocked, "border", now);
    expect(() => useItem(pack, unlocked, "border", now)).toThrow(
        expect.objectContaining({ code: "ALREADY_UNLOCKED" })
    );
    expect(profileUnlocks(pack, unlocked.profile)).toEqual({
        avatars: ["basic", "badge"],
        frames: ["free", "border"],
    });
    const equipped = updateColonyProfile(pack, unlocked, { avatar: "badge", frame: "border" }, now);
    expect(equipped.profile).toMatchObject({ avatar: "badge", frame: "border" });
    expect(equipped.items).toEqual({ badge: 2, border: 0 });
    expect(updateColonyProfile(pack, equipped, { frame: null }, now).profile.frame).toBeNull();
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
    const colony = founded(pack);
    const moderated = { ...colony, profile: { ...colony.profile, motto: "Hello", renamedAt: now } };
    const reset = resetColonyProfile(moderated, new Date(1), { reportId: "reset", attempt: 1 });

    expect(reset.profile).toEqual({ ...moderated.profile, name: "Colony-abcdefgh", motto: null });
    expect(reset.items).toEqual(colony.items);
    expect(reset.resources).toEqual(colony.resources);
    expect(reset.reports).toMatchObject([
        { id: "reset", type: "colony.profile.reset", read: false },
    ]);
});
