import {
    defaultBaseName,
    profileIdentity,
    resetBaseProfile,
    type Base,
    type BaseRepository,
    type ContentPack,
} from "@4x-engine/core";

import type { PickProfileName } from "./profile-name-retry.js";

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
    const name = pick(defaultBaseName(pack.profile, settled.id));
    const base = resetBaseProfile(settled, now, { reportId, name });

    await recordProfileReplacement(pack, bases, settled, base, now);
    return base;
}
