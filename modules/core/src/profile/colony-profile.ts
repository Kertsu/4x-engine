import type { ContentPack } from "../content/content-pack.js";
import { ProfileErrors } from "./profile-errors.js";

export type ProfileUnlocks = { avatars: string[]; frames: string[] };

export type ColonyProfile = {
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
const SHORT_ID_LENGTH = 8;

export function defaultColonyName(colonyId: string): string {
    return `Colony-${colonyId.slice(0, SHORT_ID_LENGTH)}`;
}

export function isProfileTextAllowed(rules: ContentPack["profile"], text: string): boolean {
    return !rules.bannedNamePatterns.some((pattern) => pattern.test(text));
}

/** Seeds a public name from the private label unless it is blank or blocked by moderation. */
export function foundingProfileName(
    pack: ContentPack,
    colonyId: string,
    accountName: string
): string {
    const name = accountName.trim();
    return name && isProfileTextAllowed(pack.profile, name) ? name : defaultColonyName(colonyId);
}

/** The unsuffixed name first, then #2, #3, and so on. */
export function profileNameCandidate(base: string, attempt: number): string {
    return attempt === 1 ? base : `${base}#${attempt}`;
}

export function newColonyProfile(name: string): ColonyProfile {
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
export function profileUnlocks(pack: ContentPack, profile: ColonyProfile): ProfileUnlocks {
    const available = (field: keyof ProfileUnlocks) =>
        pack.profile[field]
            .filter((entry) => entry.default || profile.unlocks[field].includes(entry.id))
            .map((entry) => entry.id);
    return { avatars: available("avatars"), frames: available("frames") };
}

/** Throws `UNKNOWN_COSMETIC` for an undeclared id or `COSMETIC_LOCKED` if not usable. */
export function requireCosmetic(
    pack: ContentPack,
    profile: ColonyProfile,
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
    profile: ColonyProfile,
    slot: CosmeticSlot,
    id: string
): ColonyProfile {
    const field = CATALOG[slot];
    if (profileUnlocks(pack, profile)[field].includes(id)) {
        throw ProfileErrors.ALREADY_UNLOCKED(`${slot} "${id}" is already unlocked`);
    }

    return {
        ...profile,
        unlocks: { ...profile.unlocks, [field]: [...profile.unlocks[field], id] },
    };
}
