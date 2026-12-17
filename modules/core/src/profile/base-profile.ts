import type { ContentPack } from "../content/content-pack.js";
import type { RandomSource } from "../port/random-source.js";
import { CommonErrors } from "../shared/domain-error.js";
import { ProfileErrors } from "./profile-errors.js";

export type ProfileUnlocks = { avatars: Array<string>; frames: Array<string> };
export type ProfileIdentity = { name: string; avatar: string };

export type BaseProfile = {
    name: string;
    avatar: string | null;
    frame: string | null;
    motto: string | null;
    unlocks: ProfileUnlocks;
    renamedAt: Date | null;
};

export type ProfileChanges = {
    name?: string;
    avatar?: string;
    frame?: string | null;
    motto?: string | null;
};

export type CosmeticSlot = "avatar" | "frame";
const CATALOG = { avatar: "avatars", frame: "frames" } as const;

const NAME_CHARACTERS = /^[\p{L}\p{Nd} _-]+$/u;
/** The fixed start of an engine-made name; at least one id character follows it. */
export const FALLBACK_NAME_PREFIX = "Base-";
/** The shortest fallback name, with one id character. Every pack's length limits allow it. */
export const SHORTEST_FALLBACK_LENGTH = FALLBACK_NAME_PREFIX.length + 1;
/** The most id characters in a fallback name. */
const SHORT_ID_LENGTH = 8;
/** Every character a base id can start with: ids are lowercase UUIDs from `randomUUID`. */
const BASE_ID_CHARACTERS = "0123456789abcdef";
/** Numbered attempts in a row without a name a rename accepts before letters take over. */
export const MAX_SKIPPED_NAME_ATTEMPTS = 1000;
const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });

/** The parts of a pack's profile rules that decide whether a name is allowed. */
type NameRules = Pick<
    ContentPack["profile"],
    "nameMinLength" | "nameMaxLength" | "bannedNamePatterns"
>;

export function isProfileTextAllowed(rules: NameRules, text: string): boolean {
    return !rules.bannedNamePatterns.some((pattern) => pattern.test(text));
}

/** Names count code points, as a player rename does. */
export function nameLength(name: string): number {
    return Array.from(name).length;
}

/**
 * The one check of a trimmed name, shared by player renames and every name the engine picks:
 * `INVALID_NAME` for a length outside the pack's limits or a character other than letters,
 * decimal digits, spaces, `_` and `-`; `NAME_NOT_ALLOWED` for a `bannedNamePatterns` match;
 * null when a player rename would accept it.
 */
export function findProfileNameProblem(
    rules: NameRules,
    name: string
): "INVALID_NAME" | "NAME_NOT_ALLOWED" | null {
    const length = nameLength(name);
    if (
        length < rules.nameMinLength ||
        length > rules.nameMaxLength ||
        !NAME_CHARACTERS.test(name)
    ) {
        return "INVALID_NAME";
    }
    return isProfileTextAllowed(rules, name) ? null : "NAME_NOT_ALLOWED";
}

export function isValidProfileName(rules: NameRules, name: string): boolean {
    return findProfileNameProblem(rules, name) === null;
}

/**
 * `Base-` and the longest prefix of the id, up to eight characters, with which a player rename
 * would accept the name: it fits `nameMaxLength` and no banned pattern matches it. Pack loading
 * guarantees that one character is allowed.
 */
export function defaultBaseName(rules: NameRules, baseId: string): string {
    const named = (length: number) => `${FALLBACK_NAME_PREFIX}${baseId.slice(0, length)}`;
    let length = SHORT_ID_LENGTH;
    while (length > 1 && !isValidProfileName(rules, named(length))) {
        length -= 1;
    }
    return named(length);
}

/**
 * The first shortest fallback name (`Base-` and one id character, for every character a base
 * id can start with) that `patterns` ban, or null. Checked when a pack loads.
 */
export function findBannedFallbackName(patterns: ReadonlyArray<RegExp>): string | null {
    return (
        shortestFallbackNames().find((name) => patterns.some((pattern) => pattern.test(name))) ??
        null
    );
}

/** A pack must leave some clash number of each length usable, so no counter stalls early. */
const SUFFIX_NUMBER_RANGES = [
    { kind: "one-digit", from: 2, to: 9 },
    { kind: "two-digit", from: 10, to: 99 },
    { kind: "three-digit", from: 100, to: 999 },
] as const;

export type BannedSuffixNumbers = { name: string; kind: string; from: number; to: number };

/**
 * The first shortest fallback name that has no clash name a rename would accept for some
 * length of number: none from 2 to 9, from 10 to 99, or from 100 to 999. The clash names are
 * the ones founding builds for this pack. Null when every one has some. Checked when a pack
 * loads.
 */
export function findBannedSuffixNumbers(rules: NameRules): BannedSuffixNumbers | null {
    for (const name of shortestFallbackNames()) {
        const starts = nameStarts(name, name);
        for (const range of SUFFIX_NUMBER_RANGES) {
            let allowed = false;
            for (let attempt = range.from; attempt <= range.to && !allowed; attempt += 1) {
                allowed = attemptName(rules, starts, attempt) !== null;
            }
            if (!allowed) {
                return { name, ...range };
            }
        }
    }
    return null;
}

function shortestFallbackNames(): Array<string> {
    return Array.from(BASE_ID_CHARACTERS, (character) => `${FALLBACK_NAME_PREFIX}${character}`);
}

/** Seeds a public name from the private label when a player rename would accept it. */
export function foundingProfileName(rules: NameRules, baseId: string, accountName: string): string {
    const name = accountName.trim();
    return isValidProfileName(rules, name) ? name : defaultBaseName(rules, baseId);
}

/**
 * Where a founding or reset is in its tries for a name: `{ number: n }` is attempt n of the
 * numbers (attempt 1 is the wanted name itself), `{ letters: n }` the try after n tries with
 * letters were taken.
 */
export type NameAttempt = { number: number } | { letters: number };

export const FIRST_NAME_ATTEMPT: NameAttempt = { number: 1 };

export type ProfileNameCandidate = { name: string; attempt: NameAttempt };

/** Letters a clash name may end in: consonants, so that they spell no words. */
const SUFFIX_LETTERS = "bcdfghjklmnpqrstvwxz";
/**
 * Letters in the first try once the numbers have run out. 20^4 is 160 000 endings, so even
 * thousands of bases with the same name clash rarely; each clash adds one letter.
 */
const FIRST_SUFFIX_LETTER_COUNT = 4;
/** Tries with letters before a founding or reset gives up. */
export const MAX_LETTER_NAME_TRIES = 10;
/** Endings drawn with one number of letters before a try takes one letter fewer. */
const MAX_LETTER_DRAWS = 20;

/** The attempt after one whose name was taken. */
export function nextNameAttempt(attempt: NameAttempt): NameAttempt {
    return "number" in attempt ? { number: attempt.number + 1 } : { letters: attempt.letters + 1 };
}

/**
 * The name of the first attempt, from `attempt` on, that has one a player rename would
 * accept, with that attempt; the next try after a clash starts with `nextNameAttempt` of it.
 *
 * Numbers come first. Attempt 1 is `name` itself, which a rename must accept; attempt n is
 * `<name> n`, the name cut so the whole fits `nameMaxLength`, never inside a visible character
 * and without a trailing space. If that is rejected (too short, or banned), shorter cuts are
 * tried, then cuts of the base's fallback name, and when none passes the attempt is skipped.
 *
 * The numbers run out after `MAX_SKIPPED_NAME_ATTEMPTS` skipped attempts in a row, or when the
 * number leaves no room for a character. Then each try ends the name in a space and random
 * consonants from `random`, four in the first try and one more after each clash, as far as
 * `nameMaxLength` leaves room for one character of the name. The name is cut as for numbers.
 * Each consonant is drawn from those with which the name so far is one a rename accepts, so a
 * pack that bans most of them still gets the few it leaves. When `MAX_LETTER_DRAWS` endings
 * of that many letters find no such name, the try takes one letter fewer, down to one. Every
 * suffixed candidate ends in a space and its number or letters, so candidates differ from
 * each other, case ignored.
 *
 * Throws `CONFLICT` after `MAX_LETTER_NAME_TRIES` tries with letters, or when the pack refuses
 * every ending it draws in one try, of every number of letters.
 */
export function profileNameCandidate(
    rules: NameRules,
    {
        name,
        baseId,
        attempt,
        random,
    }: { name: string; baseId: string; attempt: NameAttempt; random: RandomSource }
): ProfileNameCandidate {
    const starts = nameStarts(name, defaultBaseName(rules, baseId));
    const numbered = "number" in attempt ? numberCandidate(rules, starts, attempt.number) : null;
    return numbered
        ? { name: numbered.name, attempt: { number: numbered.number } }
        : lettersCandidate(rules, { starts, letters: attemptLetters(attempt), random });
}

/**
 * The candidates `profileNameCandidate` gives for `attempt` and, as if each were taken, for
 * the attempts after it, in that order, so a founding can ask which of them are free at once.
 * There are at most `count` of them, and the search for the next one stops at `count` numbers
 * past `attempt`, so that numbers the pack skips cost little work in one list. Random letters
 * come only in a list of their own: when the numbers run out after some candidates, the list
 * ends before the letters, so none are drawn while a number may still be free.
 *
 * Throws `CONFLICT` as `profileNameCandidate` does.
 */
export function profileNameCandidates(
    rules: NameRules,
    {
        name,
        baseId,
        attempt,
        random,
        count,
    }: { name: string; baseId: string; attempt: NameAttempt; random: RandomSource; count: number }
): Array<ProfileNameCandidate> {
    const starts = nameStarts(name, defaultBaseName(rules, baseId));
    if (!("number" in attempt)) {
        return [lettersCandidate(rules, { starts, letters: attempt.letters, random })];
    }
    const candidates: Array<NumberCandidate> = [];
    for (let next = attempt.number; candidates.length < count && next < attempt.number + count;) {
        const candidate = numberCandidate(rules, starts, next);
        if (candidate === null) {
            break;
        }
        candidates.push(candidate);
        next = candidate.number + 1;
    }
    return candidates.length > 0
        ? candidates.map((candidate) => ({
              name: candidate.name,
              attempt: { number: candidate.number },
          }))
        : [lettersCandidate(rules, { starts, letters: 0, random })];
}

function attemptLetters(attempt: NameAttempt): number {
    return "letters" in attempt ? attempt.letters : 0;
}

/**
 * The cuts of a name and then of its fallback name that `suffixedName` tries, worked out once
 * for all the attempts of a name.
 */
type NameStarts = { name: string; cuts: ReadonlyArray<ReadonlyArray<NameCut>> };
/** A start of a name without its trailing spaces, and its length in code points with them. */
type NameCut = { cut: string; length: number };

function nameStarts(name: string, fallback: string): NameStarts {
    return { name, cuts: [nameCuts(name), nameCuts(fallback)] };
}

/**
 * Every start of `name` at whole visible characters, longest first, without trailing spaces
 * and leaving out the empty ones. Of starts that are equal without their spaces, only the
 * shortest is kept: it fits every room the others fit, and its name is the same.
 */
function nameCuts(name: string): Array<NameCut> {
    const cuts: Array<NameCut> = [];
    let start = "";
    let length = 0;
    for (const { segment } of graphemes.segment(name)) {
        start += segment;
        length += nameLength(segment);
        const cut = start.trimEnd();
        if (cut) {
            cuts.push({ cut, length });
        }
    }
    return cuts.toReversed().filter((cut, index, all) => all[index + 1]?.cut !== cut.cut);
}

type NumberCandidate = { name: string; number: number };

/** The first numbered attempt from `from` on that has a name a rename accepts, or null. */
function numberCandidate(
    rules: NameRules,
    starts: NameStarts,
    from: number
): NumberCandidate | null {
    const last = from + MAX_SKIPPED_NAME_ATTEMPTS;
    for (let next = from; next < last && hasSuffixRoom(rules, ` ${next}`); next += 1) {
        const candidate = attemptName(rules, starts, next);
        if (candidate !== null) {
            return { name: candidate, number: next };
        }
    }
    return null;
}

function lettersCandidate(
    rules: NameRules,
    { starts, letters, random }: { starts: NameStarts; letters: number; random: RandomSource }
): ProfileNameCandidate {
    if (letters >= MAX_LETTER_NAME_TRIES) {
        throw CommonErrors.CONFLICT("no free name left for this base");
    }
    // One character of the name, a space and the letters fill `nameMaxLength` at most.
    const longest = Math.min(FIRST_SUFFIX_LETTER_COUNT + letters, rules.nameMaxLength - 2);
    for (let count = longest; count >= 1; count -= 1) {
        for (let draw = 0; draw < MAX_LETTER_DRAWS; draw += 1) {
            const candidate = drawLetters(rules, { starts, count, random });
            if (candidate !== null) {
                return { name: candidate, attempt: { letters } };
            }
        }
    }
    throw CommonErrors.CONFLICT("no free name left for this base");
}

/**
 * A name ending in `count` random consonants, drawn one after the other, each from those with
 * which the name so far is one a rename accepts; null when none passes in some place.
 */
function drawLetters(
    rules: NameRules,
    { starts, count, random }: { starts: NameStarts; count: number; random: RandomSource }
): string | null {
    let ending = "";
    let candidate: string | null = null;
    for (let place = 0; place < count; place += 1) {
        const passing = Array.from(SUFFIX_LETTERS).filter(
            (letter) => suffixedName(rules, starts, ` ${ending}${letter}`) !== null
        );
        if (passing.length === 0) {
            return null;
        }
        ending += passing[random.below(passing.length)];
        candidate = suffixedName(rules, starts, ` ${ending}`);
    }
    return candidate;
}

/** The name of one numbered attempt that a rename would accept, or null. */
function attemptName(rules: NameRules, starts: NameStarts, attempt: number): string | null {
    if (attempt === 1) {
        return starts.name;
    }
    const suffix = ` ${attempt}`;
    if (!hasSuffixRoom(rules, suffix)) {
        throw CommonErrors.CONFLICT("no free name left for this base");
    }
    return suffixedName(rules, starts, suffix);
}

function hasSuffixRoom(rules: NameRules, suffix: string): boolean {
    return rules.nameMaxLength - nameLength(suffix) >= 1;
}

/** The longest cut of the name, then of the fallback, that a rename accepts with `suffix`, or null. */
function suffixedName(rules: NameRules, starts: NameStarts, suffix: string): string | null {
    const room = rules.nameMaxLength - nameLength(suffix);
    for (const cuts of starts.cuts) {
        for (const { cut, length } of cuts) {
            if (length <= room && isValidProfileName(rules, `${cut}${suffix}`)) {
                return `${cut}${suffix}`;
            }
        }
    }
    return null;
}

export function newBaseProfile(name: string): BaseProfile {
    return {
        name,
        avatar: null,
        frame: null,
        motto: null,
        unlocks: { avatars: [], frames: [] },
        renamedAt: null,
    };
}

/** Every usable cosmetic in pack order, including the defaults. */
export function profileUnlocks(pack: ContentPack, profile: BaseProfile): ProfileUnlocks {
    return {
        avatars: availableCosmetics(pack, profile, "avatar"),
        frames: availableCosmetics(pack, profile, "frame"),
    };
}

function availableCosmetics(
    pack: ContentPack,
    profile: BaseProfile,
    slot: CosmeticSlot
): Array<string> {
    const field = CATALOG[slot];
    return pack.profile[field]
        .filter((entry) => entry.default || profile.unlocks[field].includes(entry.id))
        .map((entry) => entry.id);
}

export function equippedCosmetic(
    pack: ContentPack,
    profile: BaseProfile,
    slot: CosmeticSlot
): string | null {
    const equipped = profile[slot];
    return equipped !== null && availableCosmetics(pack, profile, slot).includes(equipped)
        ? equipped
        : null;
}

export function profileIdentity(pack: ContentPack, profile: BaseProfile): ProfileIdentity {
    return {
        name: profile.name,
        avatar:
            equippedCosmetic(pack, profile, "avatar") ??
            pack.profile.avatars.find((entry) => entry.default)!.id,
    };
}

/** Throws `UNKNOWN_COSMETIC` for an undeclared id or `COSMETIC_LOCKED` if not usable. */
export function requireCosmetic(
    pack: ContentPack,
    profile: BaseProfile,
    slot: CosmeticSlot,
    id: string
) {
    const field = CATALOG[slot];
    const entry = pack.profile[field].find((candidate) => candidate.id === id);
    if (!entry) {
        throw ProfileErrors.UNKNOWN_COSMETIC(`unknown ${slot} "${id}"`);
    }
    if (!entry.default && !profile.unlocks[field].includes(id)) {
        throw ProfileErrors.COSMETIC_LOCKED(`${slot} "${id}" is locked`);
    }
}

/** Grants a pack-declared cosmetic. Throws `ALREADY_UNLOCKED` for defaults and prior unlocks. */
export function unlockCosmetic(
    pack: ContentPack,
    profile: BaseProfile,
    slot: CosmeticSlot,
    id: string
): BaseProfile {
    const field = CATALOG[slot];
    if (profileUnlocks(pack, profile)[field].includes(id)) {
        throw ProfileErrors.ALREADY_UNLOCKED(`${slot} "${id}" is already unlocked`);
    }

    return {
        ...profile,
        unlocks: { ...profile.unlocks, [field]: [...profile.unlocks[field], id] },
    };
}
