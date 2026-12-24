import { MarchErrors, settleWith, type ContentPack, type Repositories } from "@4x-engine/core";

import { settleSourcesOf } from "../base/base-settlement.js";

/** Settles a target for dispatch checks without saving it. Throws `UNKNOWN_BASE` if missing. */
export async function getBaseAttackTarget(
    pack: ContentPack,
    repositories: Repositories,
    targetId: string,
    attackerAllianceId: string | null,
    now: Date
) {
    const found = await repositories.bases.findById(targetId);
    if (!found) {
        throw MarchErrors.UNKNOWN_BASE(`unknown base "${targetId}"`);
    }

    const target = await settleWith(pack, settleSourcesOf(repositories), found, now, {
        scope: "returns",
    });
    const allied =
        attackerAllianceId !== null &&
        attackerAllianceId === (await repositories.alliances.allianceOf(targetId));
    return { target, allied };
}
