import type { Base } from "../base/base.js";
import { creditRewards } from "../base/reward.js";
import type { ContentPack, Reward } from "../content/content-pack.js";
import { addAmounts, type Amounts } from "../shared/amounts.js";
import { PrizeErrors } from "./prize-errors.js";

/**
 * What a prize is for. `event.ranked` is a place in a frozen event ranking, `sourceId` its window.
 * Other features add kinds of their own.
 */
export type PrizeKind = "event.ranked";

/** What the player is shown about a prize: plain JSON, written when the prize is won. */
export type PrizeDetails = Record<string, string | number | null>;

/**
 * Something a base won that waits until its player collects it. A base wins at most one prize of a
 * kind per source. The reward is copied when the prize is won, so later changes to the pack don't
 * change it.
 */
export type Prize = {
    id: string;
    baseId: string;
    kind: PrizeKind;
    sourceId: string;
    details: PrizeDetails;
    reward: Reward;
    createdAt: Date;
    /** Null: it waits for good. */
    expiresAt: Date | null;
    /** Null until it is claimed. */
    claimedAt: Date | null;
};

/**
 * What crediting rewards gives a base now: resources that reach storage, debt they pay off, items,
 * and the resources that don't fit and would be lost.
 */
export type RewardPreview = {
    resources: Amounts;
    debtPaid: Amounts;
    items: Amounts;
    overflow: Amounts;
};

/** Whether the prize can still be claimed at `now`: not claimed, and not expired. */
export function isClaimable(prize: Prize, now: Date): boolean {
    return prize.claimedAt === null && (prize.expiresAt === null || prize.expiresAt > now);
}

/**
 * Credits `rewards` together to the base as a claim would, through creditRewards: storage caps
 * and debt apply. Returns the base and what it got; what doesn't fit is in `overflow`.
 */
export function creditPrizeRewards(
    pack: ContentPack,
    base: Base,
    rewards: Array<Reward>
): RewardPreview & { base: Base } {
    const credit = creditRewards(pack, base, rewards);
    const won = rewards.reduce<Amounts>((total, reward) => addAmounts(total, reward.resources), {});
    const overflow: Amounts = {};
    for (const [resourceId, amount] of Object.entries(won)) {
        const lost =
            amount - (credit.resources[resourceId] ?? 0) - (credit.debtPaid[resourceId] ?? 0);
        if (lost > 0) {
            overflow[resourceId] = lost;
        }
    }

    return {
        base: credit.base,
        resources: credit.resources,
        debtPaid: credit.debtPaid,
        items: credit.items,
        overflow,
    };
}

/** What claiming the prize alone would give the base now, settled to `now`. */
export function previewPrize(pack: ContentPack, base: Base, prize: Prize): RewardPreview {
    const { base: _credited, ...preview } = creditPrizeRewards(pack, base, [prize.reward]);

    return preview;
}

/**
 * Credits the prizes to the base, which is settled to `now`, all at once. Returns the base and
 * what it got; the caller marks the prizes claimed in the same transaction.
 *
 * Throws `UNKNOWN_PRIZE` for a prize of another base or one that has expired, and
 * `PRIZE_ALREADY_CLAIMED` for one that is claimed.
 */
export function claimPrizes(
    pack: ContentPack,
    base: Base,
    prizes: Array<Prize>,
    now: Date
): RewardPreview & { base: Base } {
    for (const prize of prizes) {
        if (prize.baseId !== base.id) {
            throw PrizeErrors.UNKNOWN_PRIZE();
        }
        if (prize.claimedAt !== null) {
            throw PrizeErrors.PRIZE_ALREADY_CLAIMED();
        }
        if (!isClaimable(prize, now)) {
            throw PrizeErrors.UNKNOWN_PRIZE("the prize has expired");
        }
    }

    return creditPrizeRewards(
        pack,
        base,
        prizes.map((prize) => prize.reward)
    );
}
