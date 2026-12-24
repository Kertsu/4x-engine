import { AllianceErrors } from "../alliance/alliance-errors.js";
import { allianceAt } from "../alliance/alliance.js";
import type { Base } from "../base/base.js";
import { unmetRequirements } from "../base/requirements.js";
import {
    clawBackRewards,
    creditRewards,
    type CountRewardCredit,
    type RewardClawback,
    type RewardCredit,
} from "../base/reward.js";
import type {
    ContentPack,
    EventTemplate,
    EventTier,
    Requirement,
} from "../content/content-pack.js";
import { isRetired, requireNotRetired } from "../content/retired.js";
import { pointsForFact, type Fact } from "../fact/fact.js";
import { fileReport } from "../report/report.js";
import { addAmounts, type Amounts } from "../shared/amounts.js";
import { addSeconds, capTime } from "../shared/time.js";
import { definitionOf, withDefinition, type EventSnapshot } from "./event-definition.js";
import { EventErrors } from "./event-errors.js";

/** One run of an event template, scheduled in the database. Facts count in `[startsAt, endsAt)`. */
export type EventWindow = {
    id: string;
    templateId: string;
    startsAt: Date;
    endsAt: Date;
    createdAt: Date;
    /**
     * The worlds it is for, or null for every world, also one that opens later. Fixed when it is
     * created. For all others it doesn't exist (see windowRunsFor).
     */
    worldIds: Array<string> | null;
    /**
     * Set once the window is finalised: claiming then ends at this moment, whatever the pack says
     * later. Until then it follows the template (see claimEndsAt).
     */
    claimEndsAt?: Date;
    /**
     * What the window runs by, once it has scored or been paid (see templateOf). Left out, it
     * runs by the pack's template, as a window that ran before snapshots does until it scores.
     */
    snapshot?: EventSnapshot;
};

/** Whose tiers: the base's own, or its copy of its alliance's. */
export type TierScope = "personal" | "alliance";

/**
 * Whose points: the base's own, its alliance's or its world's. An alliance's (or world's) points
 * are the sum of what its bases' facts scored while they were in it.
 */
export type EventScope = TierScope | "world";

type ScopedEventPoints = { id: string; points: number };

export type EventContribution = {
    windowId: string;
    personalPoints: number;
    alliance?: ScopedEventPoints;
    world?: ScopedEventPoints;
};

export type EventClaim = {
    tier: number;
    scope: TierScope;
    allianceId: string | null;
    credit: CountRewardCredit | null;
};

/**
 * A base's standing in one window: its points, the tiers it has (claimed or been delivered),
 * and whether the delivery after the claim period has run.
 */
export type EventProgress = {
    window: EventWindow;
    points: number;
    /** When `points` last rose (the moment of the last fact that scored), so ties rank by it. */
    reachedAt: Date | null;
    /** Paid tiers and the credits they granted. Legacy claims have no credit snapshot. */
    claims: Array<EventClaim>;
    delivered: boolean;
    /**
     * What this base's facts gave each alliance it was in when they landed, by alliance id, so
     * points stay with the old alliance after a transfer.
     */
    alliancePoints: Record<string, number>;
    /** When this base's facts last gave each alliance points, by alliance id. */
    allianceReachedAt: Record<string, Date>;
    /** What this base's facts gave its home world, by world id. */
    worldPoints: Record<string, number>;
    /** When this base's facts last gave each world points, by world id. */
    worldReachedAt: Record<string, Date>;
};

/**
 * What every other base has given one alliance in one window, as saved. Totals span bases
 * that may not be settled yet, so they are provisional until those settle. Once the window is
 * finalised, `final` is set and `points` is the alliance's frozen total instead, the base's own
 * points included.
 */
export type AlliancePoints = {
    window: EventWindow;
    allianceId: string;
    points: number;
    final?: boolean;
};

/** A base's progress in a window it has no points in yet. */
export function emptyProgress(window: EventWindow): EventProgress {
    return {
        window,
        points: 0,
        reachedAt: null,
        claims: [],
        delivered: false,
        alliancePoints: {},
        allianceReachedAt: {},
        worldPoints: {},
        worldReachedAt: {},
    };
}

type TierStatus = {
    points: number;
    reward: EventTier["reward"];
    reached: boolean;
    claimed: boolean;
};

/** upcoming → active (`startsAt`..`endsAt`) → ended (until `endsAt + claimSeconds`) → closed. */
export type EventState = "upcoming" | "active" | "ended" | "closed";

/** What a base sees of one window. */
export type EventStatus = {
    eventId: string;
    templateId: string;
    startsAt: Date;
    endsAt: Date;
    claimEndsAt: Date;
    state: EventState;
    points: number;
    /** Whether the base meets the template's `requires` now; facts score only while it does. */
    eligible: boolean;
    unmet: Array<Requirement>;
    tiers: Array<TierStatus>;
    /** The base's current alliance's points and tiers; null outside an alliance. */
    alliance: { allianceId: string; points: number; tiers: Array<TierStatus> } | null;
    /** Set on a window of a retired template, which runs to its end but has no successor. */
    retired?: true;
};

/**
 * Whether a window runs: always, unless its template is retired. Then only a window that started
 * before the template's `retiredAt` runs, to its end, and ranks and pays as any other; one that
 * starts at or after it never opens, nor does any without a `retiredAt`.
 */
export function windowRuns(pack: ContentPack, window: EventWindow): boolean {
    const template = pack.events.find((candidate) => candidate.id === window.templateId);
    if (!isRetired(template)) {
        return true;
    }
    return template?.retiredAt !== undefined && window.startsAt < template.retiredAt;
}

/**
 * Whether a window or schedule is for the world: one of its `worldIds`, or any when it has none.
 */
export function isForWorld({ worldIds }: Pick<EventWindow, "worldIds">, worldId: string): boolean {
    return worldIds === null || worldIds.includes(worldId);
}

/**
 * Whether a window runs for the bases of a world: it runs (see windowRuns) and is for that world. A
 * base may still have points in one that isn't, saved by a server that knew no `worldIds`. They
 * score no more and pay nothing.
 */
export function windowRunsFor(pack: ContentPack, window: EventWindow, worldId: string): boolean {
    return isForWorld(window, worldId) && windowRuns(pack, window);
}

/**
 * The window's template, or undefined if the pack no longer has it (the window is then ignored).
 * Its times come from the pack, the rest from the window's snapshot when it has one.
 */
export function templateOf(pack: ContentPack, window: EventWindow): EventTemplate | undefined {
    const template = pack.events.find((candidate) => candidate.id === window.templateId);

    return template && window.snapshot
        ? withDefinition(template, window.snapshot.definition)
        : template;
}

/**
 * The window with the definition it ran by now: its snapshot, else the template's, which saving
 * the base's progress in it makes the snapshot.
 */
function withSnapshot(window: EventWindow, template: EventTemplate): EventWindow {
    return window.snapshot
        ? window
        : { ...window, snapshot: { definition: definitionOf(template), saved: false } };
}

/** When the claim period ends and unclaimed tiers are delivered instead, at most LAST_TIME. */
export function claimEndsAt(template: EventTemplate, window: EventWindow): Date {
    return window.claimEndsAt ?? capTime(addSeconds(window.endsAt, template.claimSeconds));
}

/** The window's state at `now`; a window whose template is gone is closed. */
export function eventState(pack: ContentPack, window: EventWindow, now: Date): EventState {
    const template = templateOf(pack, window);
    if (!template || now >= claimEndsAt(template, window)) {
        return "closed";
    }
    if (now < window.startsAt) {
        return "upcoming";
    }

    return now < window.endsAt ? "active" : "ended";
}

/**
 * The points one fact earns under `template` in `scope`: the sum over every rule it matches, each
 * weighted by its scope coefficient (the rule's, else the template's, else 1) and floored.
 */
export function scoreFact(
    template: EventTemplate,
    fact: Fact,
    scope: EventScope = "personal"
): number {
    return template.rules.reduce((total, rule) => {
        const coefficient = rule.scopes[scope] ?? template.scopes[scope] ?? 1;

        return total + Math.floor(pointsForFact(rule, fact) * coefficient);
    }, 0);
}

/**
 * Scores a fact into every window that runs for the base's home world (see windowRunsFor), contains
 * `occurredAt` and whose template's `requires` the base meets as it is now: settle calls this at
 * the fact's moment, with every earlier completion applied. A fact of a base in an alliance (or
 * world) also scores for it.
 */
export function recordEventFact(pack: ContentPack, base: Base, fact: Fact) {
    const contributions: Array<EventContribution> = [];
    const events = base.events.map((progress) => {
        const { window } = progress;
        const template = templateOf(pack, window);
        const inWindow = fact.occurredAt >= window.startsAt && fact.occurredAt < window.endsAt;

        if (
            !template ||
            !inWindow ||
            !windowRunsFor(pack, window, base.homeWorldId) ||
            unmetRequirements(base, template.requires).length > 0
        ) {
            return progress;
        }

        const points = scoreFact(template, fact);
        const alliance = scoreScope(fact.allianceId, template, fact, "alliance");
        const world = scoreScope(fact.worldId, template, fact, "world");
        if (points === 0 && !alliance && !world) {
            return progress;
        }

        contributions.push({ windowId: window.id, personalPoints: points, alliance, world });
        const allianceGiven = give(
            { points: progress.alliancePoints, reachedAt: progress.allianceReachedAt },
            alliance,
            fact.occurredAt
        );
        const worldGiven = give(
            { points: progress.worldPoints, reachedAt: progress.worldReachedAt },
            world,
            fact.occurredAt
        );

        return {
            ...progress,
            window: withSnapshot(window, template),
            points: progress.points + points,
            reachedAt: points > 0 ? fact.occurredAt : progress.reachedAt,
            alliancePoints: allianceGiven.points,
            allianceReachedAt: allianceGiven.reachedAt,
            worldPoints: worldGiven.points,
            worldReachedAt: worldGiven.reachedAt,
        };
    });

    return { base: { ...base, events }, contributions };
}

/** Removes saved contributions. The caller supplies only unfinalised windows. */
export function retractEventPoints(base: Base, contributions: Array<EventContribution>): Base {
    const byWindow = new Map(contributions.map((entry) => [entry.windowId, entry]));
    const events = base.events.map((progress) => {
        const contribution = byWindow.get(progress.window.id);
        return contribution
            ? {
                  ...progress,
                  points: Math.max(0, progress.points - contribution.personalPoints),
                  alliancePoints: subtractGiven(progress.alliancePoints, contribution.alliance),
                  worldPoints: subtractGiven(progress.worldPoints, contribution.world),
              }
            : progress;
    });
    return { ...base, events };
}

function subtractGiven(points: Amounts, contribution: ScopedEventPoints | undefined): Amounts {
    if (!contribution) {
        return points;
    }
    const { id, points: removed } = contribution;
    return { ...points, [id]: Math.max(0, (points[id] ?? 0) - removed) };
}

export type EventTierScore = { windowId: string; points: number } & (
    | { scope: "personal" }
    | { scope: "alliance"; allianceId: string }
);

/** Recovers only tiers invalidated by the lowered scores, using the original targets and credits. */
export function clawBackEventTiers(base: Base, scores: Array<EventTierScore>): RewardClawback {
    const credits: Array<CountRewardCredit> = [];
    const events = base.events.map((progress) => {
        const relevant = scores.filter((score) => score.windowId === progress.window.id);
        if (relevant.length === 0) {
            return progress;
        }

        const claims = progress.claims.filter(({ scope, allianceId, credit }) => {
            if (
                credit &&
                relevant.some(
                    (score) =>
                        score.scope === scope &&
                        (score.scope === "personal" || score.allianceId === allianceId) &&
                        score.points < credit.target
                )
            ) {
                credits.push(credit);
                return false;
            }
            return true;
        });
        return { ...progress, claims };
    });
    return credits.length > 0
        ? clawBackRewards({ ...base, events }, credits)
        : { base, unrecoveredItems: {} };
}

function scoreScope(
    id: string | null,
    template: EventTemplate,
    fact: Fact,
    scope: Exclude<EventScope, "personal">
): ScopedEventPoints | undefined {
    if (id === null) {
        return undefined;
    }

    const points = scoreFact(template, fact, scope);
    return points > 0 ? { id, points } : undefined;
}

/** Points given to alliances (or worlds) by id, and when each last rose. */
type Given = { points: Record<string, number>; reachedAt: Record<string, Date> };

function give(given: Given, contribution: ScopedEventPoints | undefined, at: Date): Given {
    if (!contribution) {
        return given;
    }

    const { id, points } = contribution;
    return {
        points: { ...given.points, [id]: (given.points[id] ?? 0) + points },
        reachedAt: { ...given.reachedAt, [id]: at },
    };
}

/**
 * An alliance's points in `window`: its frozen total once the window is finalised (0 for one its
 * ranking leaves out), else what `others` (every other base) gave it plus what the base's own
 * facts gave it.
 */
export function alliancePointsIn(
    base: Base,
    window: EventWindow,
    allianceId: string,
    others: Array<AlliancePoints>
): number {
    const entries = others.filter(
        (entry) => entry.window.id === window.id && entry.allianceId === allianceId
    );
    const frozen = entries.find((entry) => entry.final);
    if (frozen) {
        return frozen.points;
    }
    if (window.claimEndsAt) {
        return 0;
    }

    const theirs = entries.reduce((total, entry) => total + entry.points, 0);

    return theirs + (progressOf(base, window).alliancePoints[allianceId] ?? 0);
}

/**
 * What a base sees of `window` at `now`. `others` are other bases' alliance points (see
 * alliancePointsIn); the alliance part is for the base's alliance now.
 */
export function eventStatus(
    pack: ContentPack,
    base: Base,
    window: EventWindow,
    now: Date,
    others: Array<AlliancePoints> = []
): EventStatus {
    const template = templateOf(pack, window);
    if (!template) {
        throw EventErrors.UNKNOWN_EVENT(`event ${window.id} has no template`);
    }

    const progress = progressOf(base, window);
    const unmet = unmetRequirements(base, template.requires);

    return {
        eventId: window.id,
        templateId: window.templateId,
        startsAt: window.startsAt,
        endsAt: window.endsAt,
        claimEndsAt: claimEndsAt(template, window),
        state: eventState(pack, window, now),
        points: progress.points,
        eligible: unmet.length === 0,
        unmet,
        tiers: tierStatuses(template.tiers, progress.points, claimedIn(progress, "personal")),
        alliance: allianceStatus(base, template, window, now, others),
        ...(isRetired(template) && { retired: true as const }),
    };
}

function allianceStatus(
    base: Base,
    template: EventTemplate,
    window: EventWindow,
    now: Date,
    others: Array<AlliancePoints>
): EventStatus["alliance"] {
    const allianceId = allianceAt(base.memberships, base.id, now);
    if (allianceId === null) {
        return null;
    }

    const points = alliancePointsIn(base, window, allianceId, others);
    const claimed = claimedIn(progressOf(base, window), "alliance");

    return { allianceId, points, tiers: tierStatuses(template.allianceTiers, points, claimed) };
}

function tierStatuses(
    tiers: Array<EventTier>,
    points: number,
    claimed: Array<number>
): Array<TierStatus> {
    return tiers.map((tier, index) => ({
        points: tier.points,
        reward: tier.reward,
        reached: points >= tier.points,
        claimed: claimed.includes(index),
    }));
}

/** The result of crediting tiers: the base and what was actually added (resources capped). */
export type TierCredit = RewardCredit;

/** Which tier list a claim is for, and other bases' alliance points for an alliance claim. */
export type ClaimOptions = { scope?: TierScope; others?: Array<AlliancePoints> };

/**
 * Claims one reached tier of `window` for a base already settled to `now`, crediting its reward
 * (resources up to the storage caps). An alliance tier is reached by the points of the base's
 * alliance now, and each member claims its own copy.
 *
 * Throws `UNKNOWN_EVENT` for a window that doesn't run for the base's home world (see
 * windowRunsFor), `EVENT_NOT_STARTED` before the window starts, `EVENT_CLOSED` after its claim
 * period, `NOT_IN_ALLIANCE` for an alliance tier outside an alliance, `UNKNOWN_TIER` for a tier the
 * template doesn't have, `TIER_NOT_REACHED` below its points and `ALREADY_CLAIMED` for a tier the
 * base has.
 */
export function claimEventTier(
    pack: ContentPack,
    base: Base,
    window: EventWindow,
    tier: number,
    now: Date,
    { scope = "personal", others = [] }: ClaimOptions = {}
): TierCredit {
    if (!windowRunsFor(pack, window, base.homeWorldId)) {
        throw EventErrors.UNKNOWN_EVENT(`event ${window.id} doesn't run for the base's world`);
    }
    const state = eventState(pack, window, now);
    if (state === "upcoming") {
        throw EventErrors.EVENT_NOT_STARTED();
    }
    if (state === "closed") {
        throw EventErrors.EVENT_CLOSED();
    }

    const progress = progressOf(base, window);
    const template = templateOf(pack, progress.window)!;
    const allianceId = scope === "alliance" ? allianceAt(base.memberships, base.id, now) : null;
    if (scope === "alliance" && allianceId === null) {
        throw AllianceErrors.NOT_IN_ALLIANCE();
    }

    const tiers = scope === "alliance" ? template.allianceTiers : template.tiers;
    const points =
        allianceId === null ? progress.points : alliancePointsIn(base, window, allianceId, others);
    if (!Number.isInteger(tier) || tier < 0 || tier >= tiers.length) {
        throw EventErrors.UNKNOWN_TIER(`event ${window.templateId} has no tier ${tier}`);
    }
    if (points < tiers[tier].points) {
        throw EventErrors.TIER_NOT_REACHED();
    }
    if (claimedIn(progress, scope).includes(tier)) {
        throw EventErrors.ALREADY_CLAIMED();
    }

    return creditTiers(
        pack,
        base,
        { ...progress, window: withSnapshot(progress.window, template) },
        [{ scope, tier, allianceId, definition: tiers[tier] }]
    );
}

function claimedIn(progress: EventProgress, scope: TierScope): Array<number> {
    return progress.claims.filter((claim) => claim.scope === scope).map((claim) => claim.tier);
}

/** Indexes of `tiers` reached at `points` and not in `claimed`. */
function dueTiers(tiers: Array<EventTier>, points: number, claimed: Array<number>): Array<number> {
    return tiers.flatMap((tier, index) =>
        points >= tier.points && !claimed.includes(index) ? [index] : []
    );
}

/**
 * At `endsAt + claimSeconds`, credits every reached tier not yet claimed (resources up to the
 * caps) and files an `event.rewarded` report, id `event:<windowId>`, when there was any. Alliance
 * tiers are those of the base's alliance at that moment, by its points in `others` plus the
 * base's own. Runs once: the progress is marked delivered.
 */
export function deliverEvent(
    pack: ContentPack,
    base: Base,
    windowId: string,
    others: Array<AlliancePoints> = []
): Base {
    const progress = base.events.find((entry) => entry.window.id === windowId)!;
    const template = templateOf(pack, progress.window);
    if (progress.delivered || !template) {
        return base;
    }
    if (!windowRunsFor(pack, progress.window, base.homeWorldId)) {
        // Points an older server, or one with an older pack, saved in it pay nothing; they are done
        // with.
        return {
            ...base,
            events: base.events.map((entry) =>
                entry.window.id === windowId ? { ...progress, delivered: true } : entry
            ),
        };
    }

    const at = claimEndsAt(template, progress.window);
    const allianceId = allianceAt(base.memberships, base.id, at);
    const alliancePoints =
        allianceId === null ? 0 : alliancePointsIn(base, progress.window, allianceId, others);
    const due = dueTiers(template.tiers, progress.points, claimedIn(progress, "personal"));
    const allianceDue =
        allianceId === null
            ? []
            : dueTiers(template.allianceTiers, alliancePoints, claimedIn(progress, "alliance"));
    // Only a payment takes the snapshot: a base passes many windows it has nothing in.
    const paid = due.length > 0 || allianceDue.length > 0;
    const delivered = {
        ...progress,
        window: paid ? withSnapshot(progress.window, template) : progress.window,
        delivered: true,
    };
    const credited = creditTiers(pack, base, delivered, [
        ...due.map((tier) => ({
            scope: "personal" as const,
            tier,
            allianceId: null,
            definition: template.tiers[tier],
        })),
        ...allianceDue.map((tier) => ({
            scope: "alliance" as const,
            tier,
            allianceId,
            definition: template.allianceTiers[tier],
        })),
    ]);
    if (due.length === 0 && allianceDue.length === 0) {
        return credited.base;
    }

    const reports = fileReport(credited.base.reports, {
        id: `event:${progress.window.id}`,
        type: "event.rewarded",
        at,
        payload: {
            eventId: progress.window.id,
            templateId: template.id,
            points: progress.points,
            tiers: due,
            allianceId,
            alliancePoints,
            allianceTiers: allianceDue,
            reward: { resources: credited.resources, items: credited.items },
        },
    });

    return { ...credited.base, reports };
}

/** The base's progress in `window`, or none yet. */
function progressOf(base: Base, window: EventWindow): EventProgress {
    return base.events.find((entry) => entry.window.id === window.id) ?? emptyProgress(window);
}

type TierAward = Omit<EventClaim, "credit"> & { definition: EventTier };

function creditTiers(
    pack: ContentPack,
    base: Base,
    progress: EventProgress,
    awards: Array<TierAward>
): TierCredit {
    const claims = [...progress.claims];
    let credit: RewardCredit = { base, resources: {}, debtPaid: {}, items: {} };
    for (const { definition, ...claim } of awards) {
        const { base: paid, ...applied } = creditRewards(pack, credit.base, [definition.reward]);
        claims.push({ ...claim, credit: { ...applied, target: definition.points } });
        credit = {
            base: paid,
            resources: addAmounts(credit.resources, applied.resources),
            debtPaid: addAmounts(credit.debtPaid, applied.debtPaid),
            items: addAmounts(credit.items, applied.items),
        };
    }

    const updated = { ...progress, claims };
    const known = base.events.some((entry) => entry.window.id === progress.window.id);
    const events = known
        ? base.events.map((entry) => (entry.window.id === progress.window.id ? updated : entry))
        : [...base.events, updated];

    return { ...credit, base: { ...credit.base, events } };
}

/**
 * What an operator asks for when scheduling a window; `endsAt` defaults to start + duration,
 * `worldIds` to null.
 */
export type WindowRequest = {
    templateId: string;
    startsAt: Date;
    endsAt?: Date;
    worldIds?: Array<string> | null;
};

/**
 * A new one-off window of a pack template. It may not start in the past: a base settled past
 * `startsAt` before the window existed could no longer score facts from then.
 *
 * Throws `UNKNOWN_EVENT_TEMPLATE` for a template the pack doesn't have, `RETIRED` for one it
 * retired, and `INVALID_EVENT_WINDOW` when it starts before `now`, doesn't end after it starts,
 * ends after LAST_TIME, or its `worldIds` are empty or repeat. Whether those worlds exist is for
 * the caller to check.
 */
export function scheduleWindow(
    pack: ContentPack,
    id: string,
    request: WindowRequest,
    now: Date
): EventWindow {
    const template = pack.events.find((candidate) => candidate.id === request.templateId);
    if (!template) {
        throw EventErrors.UNKNOWN_EVENT_TEMPLATE(`unknown event template "${request.templateId}"`);
    }
    requireNotRetired("event", template);

    const endsAt = request.endsAt ?? addSeconds(request.startsAt, template.durationSeconds);
    if (request.startsAt < now) {
        throw EventErrors.INVALID_EVENT_WINDOW("a window can't start in the past");
    }
    if (endsAt <= request.startsAt) {
        throw EventErrors.INVALID_EVENT_WINDOW("a window must end after it starts");
    }
    if (capTime(endsAt) !== endsAt) {
        throw EventErrors.INVALID_EVENT_WINDOW("a window can't end after the year 9999");
    }

    const worldIds = request.worldIds ?? null;
    if (!areDistinctWorlds(worldIds)) {
        throw EventErrors.INVALID_EVENT_WINDOW("worldIds must be distinct, at least one");
    }

    return {
        id,
        templateId: template.id,
        startsAt: request.startsAt,
        endsAt,
        createdAt: now,
        worldIds,
    };
}

/** Whether `worldIds` can say which worlds a window or schedule is for: not empty, none twice. */
export function areDistinctWorlds(worldIds: Array<string> | null): boolean {
    return worldIds === null || (worldIds.length > 0 && new Set(worldIds).size === worldIds.length);
}

/**
 * Throws `EVENT_STARTED` once the window (or schedule, from its anchor) has started: only upcoming
 * ones can be deleted.
 */
export function requireUpcoming(window: Pick<EventWindow, "startsAt">, now: Date) {
    if (now >= window.startsAt) {
        throw EventErrors.EVENT_STARTED();
    }
}

/** The longest claim period of any template: windows that ended longer ago are all closed. */
export function maxClaimSeconds(pack: ContentPack): number {
    return Math.max(0, ...pack.events.map((template) => template.claimSeconds));
}
