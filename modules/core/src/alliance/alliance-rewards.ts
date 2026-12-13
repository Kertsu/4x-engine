import type { AllianceReward, ContentPack } from "../content/content-pack.js";
import { addAmounts, type Amounts } from "../shared/amounts.js";
import { addSeconds, MS_PER_SECOND } from "../shared/time.js";
import { AllianceErrors } from "./alliance-errors.js";

/** Interval numbers through `through` are closed to claims; `individual` holds later claims. */
export type AllianceRewardClaims = { through: number; individual: Array<number> };

/** A continuous stint in one seat. A rank and a title run independently. */
export type AllianceRoleStint = {
    id: string;
    kind: "rank" | "title";
    roleId: string;
    startedAt: Date;
    endedAt: Date | null;
    claims: AllianceRewardClaims;
};

/** An interval is numbered from 1 within its stint. */
export type AllianceRewardId = { stintId: string; interval: number };
export type AllianceRewardSelection = AllianceRewardId | { all: true };
export type AllianceRewardCursor = { earnedAt: Date; stintId: string };

export type AllianceRewardAmounts = { resources: Amounts; items: Amounts };
type AllianceRewardClaim = AllianceRewardAmounts & {
    changes: Array<{ stintId: string; claims: AllianceRewardClaims }>;
};
export type AllianceRewardPayout = AllianceRewardId &
    AllianceRewardAmounts & {
        kind: AllianceRoleStint["kind"];
        roleId: string;
        earnedAt: Date;
        expiresAt: Date;
    };

type RewardWindow = {
    stint: AllianceRoleStint;
    reward: AllianceReward;
    first: number;
    last: number;
};

/** Payouts earned at or before this cut have expired; stints ended by it can be pruned. */
export function allianceRewardCutoff(pack: ContentPack, now: Date): Date {
    return addSeconds(now, -(pack.colony.allianceRewardExpirySeconds ?? 0));
}

/** Claimable payouts in expiry order, starting after the cursor, if given. */
export function listAllianceRewards(
    pack: ContentPack,
    stints: Array<AllianceRoleStint>,
    now: Date,
    page: { limit: number; after?: AllianceRewardCursor }
): Array<AllianceRewardPayout> {
    const payouts: Array<AllianceRewardPayout> = [];
    const expirySeconds = pack.colony.allianceRewardExpirySeconds ?? 0;

    for (const { stint, reward, first, last } of rewardWindows(pack, stints, now)) {
        const after = page.after;
        const cursorInterval = after ? intervalsAt(stint, reward, after.earnedAt) : 0;
        const includesCursorTime =
            after &&
            stint.id.localeCompare(after.stintId) > 0 &&
            earnedAt(stint, reward, cursorInterval).getTime() === after.earnedAt.getTime();
        const start = Math.max(first, cursorInterval + (includesCursorTime ? 0 : 1));
        const claimed = new Set(stint.claims.individual);
        let listed = 0;
        for (let interval = start; interval <= last && listed < page.limit; interval++) {
            if (!claimed.has(interval)) {
                const earned = earnedAt(stint, reward, interval);
                payouts.push({
                    stintId: stint.id,
                    interval,
                    kind: stint.kind,
                    roleId: stint.roleId,
                    earnedAt: earned,
                    expiresAt: addSeconds(earned, expirySeconds),
                    resources: reward.resources,
                    items: reward.items,
                });
                listed++;
            }
        }
    }

    return payouts
        .toSorted(
            (left, right) =>
                left.earnedAt.getTime() - right.earnedAt.getTime() ||
                left.stintId.localeCompare(right.stintId)
        )
        .slice(0, page.limit);
}

/**
 * Totals one or all eligible payouts and returns the claim changes to save with the credit.
 * Throws `UNKNOWN_ALLIANCE_REWARD` when a specified payout isn't claimable.
 */
export function claimAllianceRewards(
    pack: ContentPack,
    stints: Array<AllianceRoleStint>,
    now: Date,
    selection: AllianceRewardSelection
): AllianceRewardClaim {
    const result: AllianceRewardClaim = {
        resources: {},
        items: {},
        changes: [],
    };

    for (const { stint, reward, first, last } of rewardWindows(pack, stints, now)) {
        const individual = new Set(stint.claims.individual.filter((interval) => interval >= first));
        let through: number;
        let count: number;
        if ("all" in selection) {
            count = last - first + 1;
            for (const interval of individual) {
                if (interval <= last) {
                    individual.delete(interval);
                    count--;
                }
            }
            through = last;
        } else if (
            stint.id === selection.stintId &&
            Number.isSafeInteger(selection.interval) &&
            selection.interval >= first &&
            selection.interval <= last &&
            !individual.has(selection.interval)
        ) {
            count = 1;
            through = first - 1;
            individual.add(selection.interval);
        } else {
            continue;
        }

        if (count > 0) {
            while (individual.delete(through + 1)) {
                through++;
            }
            result.resources = addAmounts(result.resources, reward.resources, count);
            result.items = addAmounts(result.items, reward.items, count);
            result.changes.push({
                stintId: stint.id,
                claims: { through, individual: [...individual] },
            });
        }
    }

    if (!("all" in selection) && result.changes.length === 0) {
        throw AllianceErrors.UNKNOWN_ALLIANCE_REWARD();
    }

    return result;
}

function rewardWindows(
    pack: ContentPack,
    stints: Array<AllianceRoleStint>,
    now: Date
): Array<RewardWindow> {
    const cutoff = allianceRewardCutoff(pack, now);
    return stints.flatMap((stint) => {
        const roles =
            stint.kind === "rank" ? pack.colony.allianceRanks : pack.colony.allianceTitles;
        const reward = roles.find((role) => role.id === stint.roleId)?.reward;
        if (!reward) {
            return [];
        }

        const stop = stint.endedAt && stint.endedAt < now ? stint.endedAt : now;
        const first = Math.max(1, stint.claims.through + 1, intervalsAt(stint, reward, cutoff) + 1);
        const last = intervalsAt(stint, reward, stop);
        return first <= last ? [{ stint, reward, first, last }] : [];
    });
}

function intervalsAt(stint: AllianceRoleStint, reward: AllianceReward, at: Date): number {
    return Math.floor(
        (at.getTime() - stint.startedAt.getTime()) / (reward.intervalSeconds * MS_PER_SECOND)
    );
}

function earnedAt(stint: AllianceRoleStint, reward: AllianceReward, interval: number): Date {
    return addSeconds(stint.startedAt, interval * reward.intervalSeconds);
}
