import { MarchErrors, settleWith, type ContentPack, type Repositories } from "@4x-engine/core";

import { settleSourcesOf } from "../colony/colony-settlement.js";

/** Settles a target for dispatch checks without saving it. Throws `UNKNOWN_COLONY` if missing. */
export async function getColonyAttackTarget(
    pack: ContentPack,
    repositories: Repositories,
    targetId: string,
    attackerAllianceId: string | null,
    now: Date
) {
    const found = await repositories.colonies.findById(targetId);
    if (!found) {
        throw MarchErrors.UNKNOWN_COLONY(`unknown colony "${targetId}"`);
    }

    const target = await settleWith(pack, settleSourcesOf(repositories), found, now, "returns");
    const allied =
        attackerAllianceId !== null &&
        attackerAllianceId === (await repositories.alliances.allianceOf(targetId));
    return { target, allied };
}
