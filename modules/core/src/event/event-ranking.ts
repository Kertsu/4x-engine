import type { Base } from "../base/base.js";
import { creditRewards } from "../base/reward.js";
import type { ContentPack, EventTemplate, RankReward } from "../content/content-pack.js";
import { fileReport } from "../report/report.js";
import { addSeconds } from "../shared/time.js";
import { templateOf, type AlliancePoints, type EventWindow, type TierScope } from "./event.js";

/** A base's (alliance's or group's) points in one window. */
export type Standing = { id: string; points: number };

/**
 * A standing with when it reached its points: the moment of its last scoring fact (for an
 * alliance or group, the latest of its bases'). Null for points saved before that was kept.
 */
export type TimedStanding = Standing & { reachedAt: Date | null };

/** A standing with its place on the leaderboard, 1 first. */
export type RankedStanding = Standing & { rank: number };

/** A window's frozen leaderboards, saved once when it is finalised. */
export type EventResult = {
    windowId: string;
    finalizedAt: Date;
    personal: Array<RankedStanding>;
    alliance: Array<RankedStanding>;
    group: Array<RankedStanding>;
};

/** When the window can be finalised: `settleSeconds` after it ends. */
export function finalizesAt(template: EventTemplate, window: EventWindow): Date {
    return addSeconds(window.endsAt, template.settleSeconds);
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

/** Where a standing with no reached time sorts among those with one: after all of them. */
const UNKNOWN_REACHED_TIME = Number.MAX_SAFE_INTEGER;

/**
 * Ranks standings with points, most points first. Ties go to whoever reached its points first
 * (a standing with no time after those with one), then to the lower id (base, alliance or
 * group id), so every reader ranks the same standings the same way and no two share a rank.
 */
export function rankStandings(standings: Array<TimedStanding>): Array<RankedStanding> {
    const reachedTime = (standing: TimedStanding) =>
        standing.reachedAt?.getTime() ?? UNKNOWN_REACHED_TIME;

    return standings
        .filter((standing) => standing.points > 0)
        .toSorted(
            (left, right) =>
                right.points - left.points ||
                reachedTime(left) - reachedTime(right) ||
                (left.id < right.id ? -1 : left.id > right.id ? 1 : 0)
        )
        .map(({ id, points }, index) => ({ id, points, rank: index + 1 }));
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

/**
 * `others` with the frozen alliance totals of the windows in `results`: once a window is
 * finalised, alliance tiers are claimed and delivered by its frozen ranking (an alliance it left
 * out scored nothing), not by what bases have saved since.
 */
export function withFrozenTotals(
    others: Array<AlliancePoints>,
    results: Array<EventResult>
): Array<AlliancePoints> {
    return others.map((entry) => {
        const result = results.find((candidate) => candidate.windowId === entry.window.id);
        if (!result) {
            return entry;
        }

        const standing = result.alliance.find((candidate) => candidate.id === entry.allianceId);

        return { ...entry, points: standing?.points ?? 0, final: true };
    });
}
