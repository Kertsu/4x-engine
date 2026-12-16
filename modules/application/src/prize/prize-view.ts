import type { Prize, PrizeDetails, PrizeKind, Reward, RewardPreview } from "@4x-engine/core";

/** A prize as its player sees it, with what claiming it would give now. */
export type PrizeView = {
    id: string;
    kind: PrizeKind;
    sourceId: string;
    details: PrizeDetails;
    reward: Reward;
    createdAt: string;
    expiresAt: string | null;
    /** What a claim gives at this moment; `overflow` is what wouldn't fit and would be lost. */
    preview: RewardPreview;
};

/** A page of a base's prizes, and how many it can claim in all. */
export type PrizePageView = {
    prizes: Array<PrizeView>;
    /** The cursor of the next page, or null on the last one. */
    next: string | null;
    unclaimed: number;
};

/**
 * What a claim gave: how many prizes, everything they credited together, what was lost to full
 * storage, and how many prizes are left to claim.
 */
export type PrizeClaimView = RewardPreview & { claimed: number; unclaimed: number };

export function toPrizeView(prize: Prize, preview: RewardPreview): PrizeView {
    return {
        id: prize.id,
        kind: prize.kind,
        sourceId: prize.sourceId,
        details: prize.details,
        reward: prize.reward,
        createdAt: prize.createdAt.toISOString(),
        expiresAt: prize.expiresAt?.toISOString() ?? null,
        preview,
    };
}

/** The text form of a page's place: `<createdAt ISO>/<id>` of the last prize on it. */
export function toPrizeCursor(prize: Prize): string {
    return `${prize.createdAt.toISOString()}/${prize.id}`;
}
