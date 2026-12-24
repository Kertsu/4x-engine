import type { ContentPack, EventTemplate, RankReward, Reward } from "../content/content-pack.js";
import type { Prize } from "../prize/prize.js";
import { addAmounts } from "../shared/amounts.js";
import { addMilliseconds, addSeconds, capTime, MS_PER_DAY, MS_PER_SECOND } from "../shared/time.js";
import { templateOf, type EventWindow } from "./event.js";

/** A base's (alliance's or world's) points in one window. */
export type Standing = { id: string; points: number };

/**
 * A standing with its place on the leaderboard, 1 first. Most points come first, then whoever
 * reached them first (see RankingCursor), then the lower id, so every reader ranks the same
 * standings the same way and no two share a rank. Standings without points have no place. Bases and
 * alliances are ranked within their home world only, so each world has a rank 1.
 */
export type RankedStanding = Standing & { rank: number };

/**
 * A place in a ranking's order, between two entries. It names what the order goes by, not a rank:
 * ranks move while others score, but an entry whose points stay the same never changes sides.
 *
 * `reachedAt` is when the points were reached: the moment of the last fact that scored (for an
 * alliance or world, the latest of its bases'). Null for points saved before that was kept, which
 * come last among equal points.
 */
export type RankingCursor = Standing & { reachedAt: Date | null };

/**
 * A window whose rankings are frozen, saved once and for good, so a window is never frozen a
 * second time from the rows cleanup has left.
 */
export type EventResult = {
    /** As it was when it was frozen, with its claimEndsAt. */
    window: EventWindow;
    finalizedAt: Date;
    /** Whether its leaderboards can still be read. Set to false for good before any of it goes. */
    hasRankings: boolean;
};

/**
 * How far apart servers' clocks may be. A server that is behind still lets players score in a
 * window that has ended by the others' clocks.
 */
export const MAX_CLOCK_DIFFERENCE_MS = 5 * MS_PER_SECOND;

/**
 * How long a base may keep failing to settle before a freeze goes on without it, with the points
 * it has saved. *(May be revisited.)*
 */
export const SETTLE_PATIENCE_SECONDS = 10 * 60;

/** When the window's rankings are due to freeze, by the pack: `settleSeconds` after it ends. */
export function finalizesAt(template: EventTemplate, window: EventWindow): Date {
    return addSeconds(window.endsAt, template.settleSeconds);
}

/**
 * When the window's rankings freeze: once they are due (finalizesAt) and `delayMs` more have
 * passed, so that no transaction still running anywhere can score in the window. Null while its
 * template is missing from the pack: it waits for the template, so that a pack mistake put right
 * later costs nobody their prizes.
 */
export function freezesAt(pack: ContentPack, window: EventWindow, delayMs: number): Date | null {
    const template = templateOf(pack, window);

    return template ? addMilliseconds(finalizesAt(template, window), delayMs) : null;
}

/** Whether the window's rankings can freeze at `now`; see freezesAt. */
export function isFreezeDue(
    pack: ContentPack,
    window: EventWindow,
    now: Date,
    delayMs: number
): boolean {
    const at = freezesAt(pack, window, delayMs);

    return at !== null && now >= at;
}

/** The end of the claim period a frozen window keeps, at most LAST_TIME. */
export function frozenClaimEndsAt(template: EventTemplate, window: EventWindow): Date {
    return window.claimEndsAt ?? capTime(addSeconds(window.endsAt, template.claimSeconds));
}

/** Whether a refund can take points from the template's windows: one of its rules scores receipts. */
export function scoresReceipts(template: EventTemplate): boolean {
    return template.rules.some((rule) => rule.on === "receipt.granted");
}

/**
 * When the window's leaderboards stop being readable: `historyMs` after they are due to freeze. A
 * window whose template is gone from the pack has no settle time, so then it counts from its end.
 */
export function historyEndsAt(pack: ContentPack, window: EventWindow, historyMs: number): Date {
    const template = templateOf(pack, window);

    return addMilliseconds(template ? finalizesAt(template, window) : window.endsAt, historyMs);
}

/** The last rank that `ranges` reward, or 0 when they are empty. */
export function lastRewardedRank(ranges: Array<RankReward>): number {
    return Math.max(0, ...ranges.map((range) => range.to));
}

/** The reward for `rank`, or null when no range covers it. */
export function rankRewardOf(ranges: Array<RankReward>, rank: number): RankReward["reward"] | null {
    return ranges.find((range) => rank >= range.from && rank <= range.to)?.reward ?? null;
}

/** A base in an alliance at a window's end. */
export type MemberAtEnd = { baseId: string; allianceId: string };

/**
 * Who placed where in a frozen window: the paid places of each scope in every world, and the
 * alliances' members. A base or an alliance has one place at most, in its own world.
 */
export type FrozenPlaces = {
    personal: Array<RankedStanding>;
    alliance: Array<RankedStanding>;
    /** Members at `endsAt` of the alliances in `alliance`. */
    members: Array<MemberAtEnd>;
};

/**
 * The `event.ranked` prizes of a window frozen at `frozenAt`: one per base whose own rank, or its
 * alliance's at `endsAt`, earns a rank reward, with both rewards together. The details say what
 * the old rank report said: `rank` and `allianceRank` are null for a scope that earned nothing.
 * They expire `prizeExpiresDays` after the freeze, at LAST_TIME at the latest, or never. None
 * without the template.
 */
export function rankPrizes(
    pack: ContentPack,
    window: EventWindow,
    places: FrozenPlaces,
    frozenAt: Date,
    newId: () => string
): Array<Prize> {
    const template = templateOf(pack, window);
    if (!template) {
        return [];
    }

    const { rankRewards, prizeExpiresDays } = template;
    const expiresAt = prizeExpiresDays
        ? capTime(addMilliseconds(frozenAt, prizeExpiresDays * MS_PER_DAY))
        : null;
    const personal = new Map(places.personal.map((standing) => [standing.id, standing]));
    const alliances = new Map(places.alliance.map((standing) => [standing.id, standing]));
    const allianceOf = new Map(
        places.members.map(({ baseId, allianceId }) => [baseId, alliances.get(allianceId)])
    );

    const prizes: Array<Prize> = [];
    for (const baseId of new Set([...personal.keys(), ...allianceOf.keys()])) {
        const own = personal.get(baseId) ?? null;
        const alliance = allianceOf.get(baseId) ?? null;
        const ownReward = own && rankRewardOf(rankRewards.personal, own.rank);
        const allianceReward = alliance && rankRewardOf(rankRewards.alliance, alliance.rank);
        if (!ownReward && !allianceReward) {
            continue;
        }

        prizes.push({
            id: newId(),
            baseId,
            kind: "event.ranked",
            sourceId: window.id,
            details: {
                eventId: window.id,
                templateId: template.id,
                rank: ownReward ? own.rank : null,
                points: own?.points ?? 0,
                allianceId: allianceReward ? alliance.id : null,
                allianceRank: allianceReward ? alliance.rank : null,
                alliancePoints: alliance?.points ?? 0,
            },
            reward: addRewards([ownReward, allianceReward]),
            createdAt: frozenAt,
            expiresAt,
            claimedAt: null,
        });
    }

    return prizes;
}

/** The rewards together, as one. */
function addRewards(rewards: Array<Reward | null>): Reward {
    return rewards.reduce<Reward>(
        (total, reward) =>
            reward
                ? {
                      resources: addAmounts(total.resources, reward.resources),
                      items: addAmounts(total.items, reward.items),
                  }
                : total,
        { resources: {}, items: {} }
    );
}
