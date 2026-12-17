import type { Clock, ContentPack, Repositories } from "@4x-engine/core";

import { requireOwnedBase, settleBase } from "./base-settlement.js";
import { toBaseView, type BaseView } from "./base-view.js";

/**
 * The account's base as it is now. Read-only: the settled state is not written back. Throws
 * `NOT_FOUND` for a base the account doesn't own.
 */
export async function readBase(
    pack: ContentPack,
    clock: Clock,
    repositories: Repositories,
    { accountId, baseId }: { accountId: string; baseId: string }
): Promise<BaseView> {
    const base = requireOwnedBase(await repositories.bases.findById(baseId), accountId);
    const now = clock.now();

    return toBaseView(
        pack,
        await settleBase(pack, repositories, base, now),
        await repositories.prizes.countClaimable(base.id, now)
    );
}
