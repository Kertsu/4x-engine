import {
    claimPrizes,
    CommonErrors,
    previewPrize,
    PrizeErrors,
    type Base,
    type Clock,
    type ContentPack,
    type Prize,
    type PrizeCursor,
    type Repositories,
    type UnitOfWork,
} from "@4x-engine/core";

import type { PlayerActions } from "../action/player-actions.js";
import { requireOwnedBase, settleBase } from "../base/base-settlement.js";
import {
    toPrizeCursor,
    toPrizeView,
    type PrizeClaimView,
    type PrizePageView,
} from "./prize-view.js";

/** How many prizes one page lists. */
const PRIZE_PAGE_SIZE = 50;

/**
 * The most prizes one claim of all of them takes, newest first, so that the transaction and the
 * answer stay small. The answer says how many are left.
 */
export const CLAIM_ALL_LIMIT = 200;

/**
 * Prizes that bases won, such as a place in a frozen event ranking, waiting for their players to
 * collect them.
 */
export class PrizeService {
    constructor(
        private readonly pack: ContentPack,
        private readonly clock: Clock,
        private readonly unitOfWork: UnitOfWork,
        private readonly actions: PlayerActions
    ) {}

    /**
     * A page of the base's prizes that can be claimed now, newest first, each with what a claim
     * would give the base as it is now. Read-only. Throws `NOT_FOUND` for an unowned base.
     */
    listPrizes(accountId: string, baseId: string, after?: PrizeCursor): Promise<PrizePageView> {
        return this.unitOfWork.run(async (repositories) => {
            const base = requireOwnedBase(await repositories.bases.findById(baseId), accountId);
            const now = this.clock.now();
            const settled = await settleBase(this.pack, repositories, base, now);
            const found = await repositories.prizes.listClaimable(base.id, now, {
                // One more, to know whether another page follows.
                limit: PRIZE_PAGE_SIZE + 1,
                after,
            });
            const page = found.slice(0, PRIZE_PAGE_SIZE);

            return {
                prizes: page.map((prize) =>
                    toPrizeView(prize, previewPrize(this.pack, settled, prize))
                ),
                next: found.length > page.length ? toPrizeCursor(page.at(-1)!) : null,
                unclaimed: await repositories.prizes.countClaimable(base.id, now),
            };
        });
    }

    /**
     * Claims one prize. Throws `NOT_FOUND` for an unowned base, `UNKNOWN_PRIZE` for a prize the
     * base doesn't have or that has expired, and `PRIZE_ALREADY_CLAIMED`.
     */
    claimPrize(accountId: string, baseId: string, prizeId: string): Promise<PrizeClaimView> {
        return this.actions.runForResult(accountId, baseId, (repositories) =>
            this.claim(repositories, accountId, baseId, async (base) => {
                // Locked: cleanup deleting it at its expiry waits for the claim, or is seen.
                const prize = await repositories.prizes.find(base.id, prizeId, true);
                if (!prize) {
                    throw PrizeErrors.UNKNOWN_PRIZE();
                }

                return [prize];
            })
        );
    }

    /**
     * Claims up to CLAIM_ALL_LIMIT of the base's prizes that can be claimed, newest first, all in
     * one save. With none, it claims nothing. Throws `NOT_FOUND` for an unowned base.
     */
    claimAll(accountId: string, baseId: string): Promise<PrizeClaimView> {
        return this.actions.runForResult(accountId, baseId, (repositories) =>
            this.claim(repositories, accountId, baseId, (base, now) =>
                repositories.prizes.listClaimable(base.id, now, {
                    limit: CLAIM_ALL_LIMIT,
                    lock: true,
                })
            )
        );
    }

    /**
     * Locks and settles the base, credits the prizes `pick` chooses, and marks them claimed, all
     * in the caller's transaction.
     */
    private async claim(
        repositories: Repositories,
        accountId: string,
        baseId: string,
        pick: (base: Base, now: Date) => Promise<Array<Prize>>
    ): Promise<PrizeClaimView> {
        const { bases, prizes } = repositories;
        const base = requireOwnedBase(await bases.findByIdForUpdate(baseId), accountId);
        // After the lock: a claim that waited for it counts from when it runs.
        const now = this.clock.now();
        const chosen = await pick(base, now);

        const settled = await settleBase(this.pack, repositories, base, now);
        const { base: credited, ...gained } = claimPrizes(this.pack, settled, chosen, now);
        await bases.update(credited);
        const claimedCount = await prizes.markClaimed(
            chosen.map((prize) => prize.id),
            now
        );
        if (claimedCount !== chosen.length) {
            // The base's lock makes this impossible; never credit a prize twice.
            throw CommonErrors.CONFLICT("a prize was claimed meanwhile");
        }

        return {
            ...gained,
            claimed: claimedCount,
            unclaimed: await prizes.countClaimable(base.id, now),
        };
    }
}
