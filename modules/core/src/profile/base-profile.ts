import type { ContentPack } from "../content/content-pack.js";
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
/** Attempts in a row without a name a rename accepts before a founding or reset gives up. */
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
        for (const range of SUFFIX_NUMBER_RANGES) {
            let allowed = false;
            for (let attempt = range.from; attempt <= range.to && !allowed; attempt += 1) {
                allowed = attemptName(rules, { name, fallback: name, attempt }) !== null;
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

export type ProfileNameCandidate = { name: string; attempt: number };

/**
 * The name of the first attempt, from `attempt` on, that has one a player rename would
 * accept, with that attempt; the next try after a clash starts after it. Attempt 1 is `name`
 * itself, which a rename must accept; attempt n is `<name> n`, the name cut so the whole fits
 * `nameMaxLength`, never inside a visible character and without a trailing space. If that is
 * rejected (too short, or banned), shorter cuts are tried, then cuts of the base's fallback
 * name, and when none passes the attempt is skipped. Every suffixed candidate ends in a space
 * and its number, so candidates differ from each other, case ignored. Throws `CONFLICT` after
 * `MAX_SKIPPED_NAME_ATTEMPTS` skipped attempts in a row, or when the suffix leaves no room for
 * a character.
 */
export function profileNameCandidate(
    rules: NameRules,
    { name, baseId, attempt }: { name: string; baseId: string; attempt: number }
): ProfileNameCandidate {
    const fallback = defaultBaseName(rules, baseId);
    for (let next = attempt; next < attempt + MAX_SKIPPED_NAME_ATTEMPTS; next += 1) {
        const candidate = attemptName(rules, { name, fallback, attempt: next });
        if (candidate !== null) {
            return { name: candidate, attempt: next };
        }
    }
    throw CommonErrors.CONFLICT("no free name left for this base");
}

/** The name of one attempt that a rename would accept, or null. */
function attemptName(
    rules: NameRules,
    { name, fallback, attempt }: { name: string; fallback: string; attempt: number }
): string | null {
    if (attempt === 1) {
        return name;
    }
    const suffix = ` ${attempt}`;
    const room = rules.nameMaxLength - nameLength(suffix);
    if (room < 1) {
        throw CommonErrors.CONFLICT("no free name left for this base");
    }
    for (const start of [name, fallback]) {
        for (let length = room; length >= 1; length -= 1) {
            const cut = cutName(start, length).trimEnd();
            if (cut && isValidProfileName(rules, `${cut}${suffix}`)) {
                return `${cut}${suffix}`;
            }
        }
    }
    return null;
}

/** The longest start of `name` of at most `maxLength` code points that splits no grapheme. */
function cutName(name: string, maxLength: number): string {
    let cut = "";
    let length = 0;
    for (const { segment } of graphemes.segment(name)) {
        length += nameLength(segment);
        if (length > maxLength) {
            break;
        }
        cut += segment;
    }
    return cut;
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
