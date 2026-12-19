import { expect, it } from "vitest";

import {
    defaultBaseName,
    FIRST_NAME_ATTEMPT,
    findProfileNameProblem,
    foundBase,
    foundingProfileName,
    parseContentPack,
    MAX_LETTER_NAME_TRIES,
    MAX_SKIPPED_NAME_ATTEMPTS,
    nextNameAttempt,
    profileNameCandidate,
    profileNameCandidates,
    profileUnlocks,
    questStatuses,
    resetBaseProfile,
    updateBaseProfile,
    useItem,
    type ContentPack,
    type NameAttempt,
    type RandomSource,
} from "../src/index.js";
import { fixedRandom } from "./fixed-random.js";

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
/** Numbers never roll: the source fails when asked. */
const noLetters = () => fixedRandom([]);
type NameRules = ContentPack["profile"];
const candidateIn = (profile: object, name: string, attempt: number) =>
    profileNameCandidate(rulesOf(profile), {
        name,
        baseId: id,
        attempt: { number: attempt },
        random: noLetters(),
    });
/** The candidate from `attempt` on, with `values` as the letters drawn. */
const from = (rules: NameRules, name: string, attempt: NameAttempt, values: Array<number>) =>
    profileNameCandidate(rules, { name, baseId: id, attempt, random: fixedRandom(values) });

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
        profileNameCandidate(rules, {
            name,
            baseId: id,
            attempt: { number: attempt },
            random: noLetters(),
        }).name;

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
    expect(candidateIn(bad, "Badgers", 100)).toEqual({ name: "Ba 100", attempt: { number: 100 } });
    const tight = { nameMinLength: 6, nameMaxLength: 6 };
    expect(candidateIn(tight, "Abc  d", 2)).toEqual({ name: "Base 2", attempt: { number: 2 } });
    const fallbackCut = { bannedNamePatterns: ["^w.*\\d$", "d 2$"] };
    expect(candidateIn(fallbackCut, "Word", 2)).toEqual({
        name: "Base-0123abc 2",
        attempt: { number: 2 },
    });
});

it("skips an attempt without a name a rename would accept", () => {
    const banned69 = { bannedNamePatterns: ["69"] };
    expect(candidateIn(banned69, "Player", 68)).toEqual({
        name: "Player 68",
        attempt: { number: 68 },
    });
    expect(candidateIn(banned69, "Player", 69)).toEqual({
        name: "Player 70",
        attempt: { number: 70 },
    });
    const tight = { ...banned69, nameMinLength: 6, nameMaxLength: 6 };
    expect(candidateIn(tight, "Base-0", 69)).toEqual({ name: "Bas 70", attempt: { number: 70 } });
});

it("takes letters after a thousand skipped attempts or once the number leaves no room", () => {
    // Pack loading refuses this pattern; the letters still cover patterns it can't foresee.
    const banning = (pattern: RegExp) => ({
        ...rulesOf({}),
        bannedNamePatterns: [pattern],
    });
    const upTo1000 = banning(/ ([2-9]|[1-9]\d|[1-9]\d\d|1000)$/u);
    const upTo1001 = banning(/ ([2-9]|[1-9]\d|[1-9]\d\d|100[01])$/u);
    expect(from(upTo1000, "Player", { number: 2 }, [])).toEqual({
        name: "Player 1001",
        attempt: { number: 1001 },
    });
    expect(from(upTo1001, "Player", { number: 2 }, [0, 1, 2, 3])).toEqual({
        name: "Player bcdf",
        attempt: { letters: 0 },
    });

    // A pack banning `\d{4}` boots; from the 1000th base wanting one name on, letters follow.
    const fourDigits = rulesOf({ bannedNamePatterns: ["\\d{4}"] });
    expect(from(fourDigits, "Player", { number: 999 }, [])).toEqual({
        name: "Player 999",
        attempt: { number: 999 },
    });
    expect(from(fourDigits, "Player", { number: 1000 }, [0, 1, 2, 3])).toEqual({
        name: "Player bcdf",
        attempt: { letters: 0 },
    });
    expect(from(fourDigits, "Player", { letters: 1 }, [19, 18, 17, 16, 15])).toEqual({
        name: "Player zxwvt",
        attempt: { letters: 1 },
    });

    // At `nameMaxLength` 6 the name is cut to one character, and the letters stay at four.
    const small = rulesOf({ nameMinLength: 3, nameMaxLength: 6 });
    expect(from(small, "Base-0", { number: 9999 }, [])).toEqual({
        name: "B 9999",
        attempt: { number: 9999 },
    });
    expect(from(small, "Base-0", { number: 10_000 }, [0, 1, 2, 3])).toEqual({
        name: "B bcdf",
        attempt: { letters: 0 },
    });
    expect(from(small, "Base-0", { letters: 5 }, [4, 5, 6, 7])).toEqual({
        name: "B ghjk",
        attempt: { letters: 5 },
    });
});

it("gives the 1000th base and more with one name a free name in a few tries with \\d{4}", () => {
    const rules = rulesOf({ bannedNamePatterns: ["\\d{4}"] });
    const taken = new Set([
        "player",
        ...Array.from({ length: 998 }, (_, index) => `player ${index + 2}`),
    ]);
    let seed = 1;
    const random = {
        below: (limit: number) => (seed = (seed * 48_271) % 2_147_483_647) % limit,
    };

    for (let base = 1000; base < 1010; base += 1) {
        // Numbers 1 to 998 are taken one try each, as before; the walk starts at the last one.
        let attempt: NameAttempt = { number: 999 };
        let letterTries = 0;
        for (;;) {
            const candidate = profileNameCandidate(rules, {
                name: "Player",
                baseId: id,
                attempt,
                random,
            });
            expect(findProfileNameProblem(rules, candidate.name)).toBeNull();
            if (!taken.has(candidate.name.toLowerCase())) {
                expect(candidate.name).toMatch(/^Player [b-df-hj-np-tv-z]{4,}$/u);
                taken.add(candidate.name.toLowerCase());
                break;
            }
            letterTries += "letters" in candidate.attempt ? 1 : 0;
            attempt = nextNameAttempt(candidate.attempt);
        }
        expect(letterTries).toBeLessThanOrEqual(1);
    }
    expect(taken.size).toBe(1009);
});

it.each([64, 1000])(
    "picks past a thousand banned numbers with each cut of the name checked once per number at nameMaxLength %i",
    (nameMaxLength) => {
        const fourDigits = /\d{4}/iu;
        let checks = 0;
        const check = fourDigits.test.bind(fourDigits);
        fourDigits.test = (text) => {
            checks += 1;
            return check(text);
        };
        const rules = { ...rulesOf({ nameMaxLength }), bannedNamePatterns: [fourDigits] };

        expect(from(rules, "Player", { number: 1000 }, [0, 1, 2, 3])).toEqual({
            name: "Player bcdf",
            attempt: { letters: 0 },
        });
        // `Player` has 6 cuts and its fallback name `Base-012`, as `\d{4}` bans `0123`, has 8.
        // Each is checked once per number; the letters take a few checks more.
        const cuts = 6 + 8;
        expect(checks).toBeGreaterThan(MAX_SKIPPED_NAME_ATTEMPTS * cuts);
        expect(checks).toBeLessThan(MAX_SKIPPED_NAME_ATTEMPTS * cuts + 200);
    }
);

/** The candidates for `Player` from `attempt` on, at most `count`, with `values` as letters. */
const list = (profile: object, attempt: NameAttempt, count: number, values: Array<number>) =>
    profileNameCandidates(rulesOf(profile), {
        name: "Player",
        baseId: id,
        attempt,
        random: fixedRandom(values),
        count,
    });
const numbers = (candidates: Array<{ attempt: NameAttempt }>) =>
    candidates.map(({ attempt }) => ("number" in attempt ? attempt.number : null));

it("lists the candidates of the attempts after one another, as if each were taken", () => {
    // The same names as one candidate after another, skipping a number a rename refuses.
    const banned69 = list({ bannedNamePatterns: ["69"] }, { number: 66 }, 6, []);
    expect(banned69.map(({ name }) => name)).toEqual([
        "Player 66",
        "Player 67",
        "Player 68",
        "Player 70",
        "Player 71",
    ]);
    let attempt: NameAttempt = { number: 66 };
    for (const candidate of banned69) {
        expect(from(rulesOf({ bannedNamePatterns: ["69"] }), "Player", attempt, [])).toEqual(
            candidate
        );
        attempt = nextNameAttempt(candidate.attempt);
    }
    expect(numbers(list({}, FIRST_NAME_ATTEMPT, 3, []))).toEqual([1, 2, 3]);

    // The search for the next candidate stops at `count` numbers past the first attempt.
    expect(numbers(list({ bannedNamePatterns: [" [3-9]$"] }, { number: 2 }, 5, []))).toEqual([
        2, 10,
    ]);

    // The letters come in a list of their own, so none are drawn while a number is left.
    const fourDigits = { bannedNamePatterns: ["\\d{4}"] };
    expect(numbers(list(fourDigits, { number: 998 }, 5, []))).toEqual([998, 999]);
    expect(list(fourDigits, { number: 1000 }, 5, [0, 1, 2, 3])).toEqual([
        { name: "Player bcdf", attempt: { letters: 0 } },
    ]);
    expect(list(fourDigits, { letters: 1 }, 5, [0, 1, 2, 3, 4])).toEqual([
        { name: "Player bcdfg", attempt: { letters: 1 } },
    ]);
});

/** The first name with letters for `profile`, with `values` as the letters drawn. */
const lettersIn = (profile: object, name: string, values: Array<number>) =>
    from(rulesOf(profile), name, { letters: 0 }, values).name;

it("checks every whole name with letters and leaves out letters a pack bans", () => {
    // Without `k` the 7th consonant is `l`; packs' patterns ignore case.
    expect(lettersIn({ bannedNamePatterns: ["K"] }, "Player", [7, 7, 7, 7])).toBe("Player llll");
    // A letter that would complete a banned run is left out in its place: `c` after `b`.
    expect(lettersIn({ bannedNamePatterns: ["bc"] }, "Player", [0, 1, 2, 3])).toBe("Player bddf");
    // A word across the name and the letters cuts the name shorter.
    expect(lettersIn({ bannedNamePatterns: ["r b"] }, "Player", [0, 1, 2, 3])).toBe("Playe bcdf");
});

/** Rules that ban 4 digits in a row and `pattern`. */
const fourDigits = (pattern: string) => rulesOf({ bannedNamePatterns: ["\\d{4}", pattern] });
/** A random source that always answers `value`. */
const always = (value: number) => ({ below: () => value });
/** The candidate after the 999 numbers of `Player`. */
const run = (rules: NameRules, random: RandomSource) =>
    profileNameCandidate(rules, {
        name: "Player",
        baseId: id,
        attempt: { number: 1000 },
        random,
    });

it("finds letters a pack allows when it bans short names, runs or most consonants", () => {
    // A whole-name pattern doesn't ban a consonant that is only part of a name.
    expect(from(fourDigits("^\\w{1,2}$"), "Player", { number: 1000 }, [0, 1, 2, 3])).toEqual({
        name: "Player bcdf",
        attempt: { letters: 0 },
    });
    // No run of four passes, so the try takes three letters.
    expect(run(fourDigits("[b-df-hj-np-tv-z]{4}"), always(0))).toEqual({
        name: "Player bbb",
        attempt: { letters: 0 },
    });
    // Only `x` and `z` are left after a space; every letter is drawn from those two.
    const twoLeft = fourDigits(" .*[b-df-hj-np-tvw]");
    expect(from(twoLeft, "Player", { number: 1000 }, [0, 1, 1, 0])).toEqual({
        name: "Player xzzx",
        attempt: { letters: 0 },
    });
    expect(run(twoLeft, always(1)).name).toBe("Player zzzz");
});

it("fails with CONFLICT when a pack allows no letters, or after the last try with letters", () => {
    const conflict = expect.objectContaining({ code: "CONFLICT" });

    const noEnding = rulesOf({ bannedNamePatterns: ["\\d{4}", " \\p{L}+$"] });
    const draws = fixedRandom(Array.from({ length: 1000 }, () => 0));
    expect(() =>
        profileNameCandidate(noEnding, {
            name: "Player",
            baseId: id,
            attempt: { number: 1000 },
            random: draws,
        })
    ).toThrow(conflict);
    // No consonant passes in the first place, so nothing is drawn.
    expect(draws.asked).toBe(0);

    // Loading refuses this pack, since it bans the fallback names; no letter is left.
    const noConsonant = { ...rulesOf({}), bannedNamePatterns: [/[b-df-hj-np-tv-z]/iu] };
    expect(() => from(noConsonant, "Aua", { letters: 0 }, [])).toThrow(conflict);

    const rules = rulesOf({});
    const last = MAX_LETTER_NAME_TRIES - 1;
    const zeros = Array.from({ length: 13 }, () => 0);
    expect(from(rules, "Player", { letters: last }, zeros)).toEqual({
        name: `Pl ${"b".repeat(13)}`,
        attempt: { letters: last },
    });
    expect(() => from(rules, "Player", { letters: MAX_LETTER_NAME_TRIES }, [])).toThrow(conflict);
});

it("fits the fallback name of a reset to a small nameMaxLength, suffixed on a clash", () => {
    const rules = rulesOf({ nameMaxLength: 8 });
    const name = defaultBaseName(rules, id);

    expect(name).toBe("Base-012");
    const attempt = { number: 2 };
    expect(
        profileNameCandidate(rules, { name, baseId: id, attempt, random: noLetters() }).name
    ).toBe("Base-0 2");
});
