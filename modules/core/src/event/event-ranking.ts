import type { Base } from "../base/base.js";
import { creditRewards } from "../base/reward.js";
import type { ContentPack, EventTemplate, RankReward } from "../content/content-pack.js";
import { fileReport } from "../report/report.js";
import { addMilliseconds, addSeconds } from "../shared/time.js";
import { templateOf, type EventWindow, type TierScope } from "./event.js";

/** A base's (alliance's or group's) points in one window. */
export type Standing = { id: string; points: number };

/**
 * A standing with its place on the leaderboard, 1 first. Most points come first, then whoever
 * reached them first (see RankingCursor), then the lower id, so every reader ranks the same
 * standings the same way and no two share a rank. Standings without points have no place.
 */
export type RankedStanding = Standing & { rank: number };

/**
 * A place in a ranking's order, between two entries. It names what the order goes by, not a rank:
 * ranks move while others score, but an entry whose points stay the same never changes sides.
 *
 * `reachedAt` is when the points were reached: the moment of the last fact that scored (for an
 * alliance or group, the latest of its bases'). Null for points saved before that was kept, which
 * come last among equal points.
 */
export type RankingCursor = Standing & { reachedAt: Date | null };

/**
 * A finalised window, saved once and for good, so a window is never finalised a second time from
 * the rows cleanup has left.
 */
export type EventResult = {
    /** As it was when it was finalised, with its claimEndsAt. */
    window: EventWindow;
    finalizedAt: Date;
    /** Whether its leaderboards can still be read. Set to false for good before any of it goes. */
    hasRankings: boolean;
};

/** When the window can be finalised: `settleSeconds` after it ends. */
export function finalizesAt(template: EventTemplate, window: EventWindow): Date {
    return addSeconds(window.endsAt, template.settleSeconds);
}

/**
 * When the window's leaderboards stop being readable: `historyMs` after it can be finalised. A
 * window whose template is gone from the pack has no settle time, so then it counts from its end.
 */
export function historyEndsAt(pack: ContentPack, window: EventWindow, historyMs: number): Date {
    const template = templateOf(pack, window);

    return addMilliseconds(template ? finalizesAt(template, window) : window.endsAt, historyMs);
}

/** Whether the window's template is in the pack and its finalisation time has come. */
export function isFinalizable(pack: ContentPack, window: EventWindow, now: Date): boolean {
    const template = templateOf(pack, window);

    return template !== undefined && now >= finalizesAt(template, window);
}

/** Whether the template pays anything by rank. */
export function hasRankRewards(template: EventTemplate): boolean {
    return template.rankRewards.personal.length + template.rankRewards.alliance.length > 0;
}

/** The last rank that `ranges` reward, or 0 when they are empty. */
export function lastRewardedRank(ranges: Array<RankReward>): number {
    return Math.max(0, ...ranges.map((range) => range.to));
}

/** The reward for `rank`, or null when no range covers it. */
export function rankRewardOf(ranges: Array<RankReward>, rank: number): RankReward["reward"] | null {
    return ranges.find((range) => rank >= range.from && rank <= range.to)?.reward ?? null;
}

/** Where one base placed in a finalised window: its own standing, and its alliance's. */
export type Placing = {
    personal: RankedStanding | null;
    /** The alliance the base was in at `endsAt`, if that alliance ranked. */
    alliance: RankedStanding | null;
};

/**
 * Credits the base's rank rewards for `window` (resources up to the caps), already settled to
 * `at`, and files an `event.rewarded` report, id `event-rank:<windowId>`, dated `at`. Returns the
 * base unchanged when neither placing earns a reward.
 */
export function rewardRanking(
    pack: ContentPack,
    base: Base,
    window: EventWindow,
    placing: Placing,
    at: Date
): Base {
    const template = templateOf(pack, window);
    if (!template) {
        return base;
    }

    const rewardOf = (scope: TierScope) => {
        const standing = placing[scope];
        return standing ? rankRewardOf(template.rankRewards[scope], standing.rank) : null;
    };
    const personal = rewardOf("personal");
    const alliance = rewardOf("alliance");
    const rewards = [personal, alliance].filter((reward) => reward !== null);
    if (rewards.length === 0) {
        return base;
    }

    const credited = creditRewards(pack, base, rewards);
    const reports = fileReport(credited.base.reports, {
        id: `event-rank:${window.id}`,
        type: "event.rewarded",
        at,
        payload: {
            eventId: window.id,
            templateId: template.id,
            rank: personal ? placing.personal!.rank : null,
            points: placing.personal?.points ?? 0,
            allianceId: alliance ? placing.alliance!.id : null,
            allianceRank: alliance ? placing.alliance!.rank : null,
            alliancePoints: placing.alliance?.points ?? 0,
            reward: { resources: credited.resources, items: credited.items },
        },
    });

    return { ...credited.base, reports };
}
