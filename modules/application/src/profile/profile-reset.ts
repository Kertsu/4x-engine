import {
    defaultBaseName,
    DomainError,
    profileIdentity,
    ProfileErrors,
    resetBaseProfile,
    type Base,
    type BaseRepository,
    type ContentPack,
    type RandomSource,
} from "@4x-engine/core";

import { withAvailableProfileName, type PickProfileName } from "./profile-name-retry.js";

/** `NAME_TAKEN` of one base among several that one unit of work names (see `saveNamed`). */
class BaseNameTaken extends Error {
    constructor(readonly baseId: string) {
        super(`another base took the name of ${baseId}`);
    }
}

/**
 * Like `withAvailableProfileName`, for several bases that one unit of work names: `write` gets a
 * pick for each base, and saves each with `saveNamed`. When a save finds the name taken, only that
 * base's pick moves on, and the whole unit of work runs again; the others keep their names.
 */
export function withAvailableProfileNames<Result>(
    rules: ContentPack["profile"],
    baseIds: ReadonlyArray<string>,
    random: RandomSource,
    write: (picks: ReadonlyMap<string, PickProfileName>) => Promise<Result>,
    picks: ReadonlyMap<string, PickProfileName> = new Map()
): Promise<Result> {
    const [baseId, ...rest] = baseIds;
    if (baseId === undefined) {
        return write(picks);
    }

    return withAvailableProfileName(rules, baseId, random, async (pick) => {
        try {
            return await withAvailableProfileNames(
                rules,
                rest,
                random,
                write,
                new Map([...picks, [baseId, pick]])
            );
        } catch (error) {
            // Only this base's pick moves on: the name taken was its own.
            if (error instanceof BaseNameTaken && error.baseId === baseId) {
                throw ProfileErrors.NAME_TAKEN();
            }
            throw error;
        }
    });
}

/**
 * Saves a base that `withAvailableProfileNames` named. Throws its own error for `NAME_TAKEN`,
 * which no other code catches, so the unit of work fails as it would, and only the pick of this
 * base moves on.
 */
export async function saveNamed(bases: BaseRepository, base: Base): Promise<void> {
    try {
        await bases.update(base);
    } catch (error) {
        if (error instanceof DomainError && error.code === "NAME_TAKEN") {
            throw new BaseNameTaken(base.id);
        }
        throw error;
    }
}

/**
 * Keeps the name and avatar a base had before `changed`, when either changed, so reports of
 * earlier moments show the base as it was then.
 */
export async function recordProfileReplacement(
    pack: ContentPack,
    bases: BaseRepository,
    previous: Base,
    changed: Base,
    now: Date
): Promise<void> {
    const before = profileIdentity(pack, previous.profile);
    const after = profileIdentity(pack, changed.profile);
    if (before.name !== after.name || before.avatar !== after.avatar) {
        await bases.recordProfileReplacement(changed.id, now, before);
    }
}

/**
 * The reset of a profile without the player: a settled, locked base gets its fallback name,
 * picked with `pick` from `withAvailableProfileName`, and loses its motto. It files the
 * `base.profile.reset` report and keeps the replaced name in the base's history. Returns the base
 * for the caller to save, which throws `NAME_TAKEN` when another base took the name meanwhile.
 */
export async function resetToFallbackName(
    pack: ContentPack,
    bases: BaseRepository,
    settled: Base,
    now: Date,
    { reportId, pick }: { reportId: string; pick: PickProfileName }
): Promise<Base> {
    const name = await pick(defaultBaseName(pack.profile, settled.id), {
        homeWorldId: settled.homeWorldId,
        bases,
    });
    const base = resetBaseProfile(settled, now, { reportId, name });

    await recordProfileReplacement(pack, bases, settled, base, now);
    return base;
}
