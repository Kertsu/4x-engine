import { AllianceErrors } from "../alliance/alliance-errors.js";
import { allianceAt } from "../alliance/alliance.js";
import type { Colony } from "../colony/colony.js";
import { unmetRequirements, type Requirement } from "../colony/requirements.js";
import {
    clawBackRewards,
    creditRewards,
    type CountRewardCredit,
    type RewardClawback,
    type RewardCredit,
} from "../colony/reward.js";
import type { ContentPack, EventTemplate, EventTier } from "../content/content-pack.js";
import { pointsForFact, type Fact } from "../fact/fact.js";
import { fileReport } from "../report/report.js";
import { addAmounts, type Amounts } from "../shared/amounts.js";
import { addSeconds } from "../shared/time.js";
import { EventErrors } from "./event-errors.js";

/** One run of an event template, scheduled in the database. Facts count in `[startsAt, endsAt)`. */
export type EventWindow = {
    id: string;
    templateId: string;
    startsAt: Date;
    endsAt: Date;
    createdAt: Date;
};

/** Whose tiers: the colony's own, or its copy of its alliance's. */
export type TierScope = "personal" | "alliance";

/**
 * Whose points: the colony's own, its alliance's or its group's. An alliance's (or group's) points
 * are the sum of what its colonies' facts scored while they were in it.
 */
export type EventScope = TierScope | "group";

type ScopedEventPoints = { id: string; points: number };

export type EventContribution = {
    windowId: string;
    personalPoints: number;
    alliance?: ScopedEventPoints;
    group?: ScopedEventPoints;
};

export type EventClaim = {
    tier: number;
    scope: TierScope;
    allianceId: string | null;
    credit: CountRewardCredit | null;
};

/**
 * A colony's standing in one window: its points, the tiers it has (claimed or been delivered),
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
     * What this colony's facts gave each alliance it was in when they landed, by alliance id, so
     * points stay with the old alliance after a transfer.
     */
    alliancePoints: Record<string, number>;
    /** When this colony's facts last gave each alliance points, by alliance id. */
    allianceReachedAt: Record<string, Date>;
    /** What this colony's facts gave each group it was in when they landed, by group id. */
    groupPoints: Record<string, number>;
    /** When this colony's facts last gave each group points, by group id. */
    groupReachedAt: Record<string, Date>;
};

/**
 * What every other colony has given one alliance in one window, as saved. Totals span colonies
 * that may not be settled yet, so they are provisional until those settle. Once the window is
 * finalised, `final` is set and `points` is the alliance's frozen total instead, the colony's own
 * points included (see withFrozenTotals).
 */
export type AlliancePoints = {
    window: EventWindow;
    allianceId: string;
    points: number;
    final?: boolean;
};

/** A colony's progress in a window it has no points in yet. */
export function emptyProgress(window: EventWindow): EventProgress {
    return {
        window,
        points: 0,
        reachedAt: null,
        claims: [],
        delivered: false,
        alliancePoints: {},
        allianceReachedAt: {},
        groupPoints: {},
        groupReachedAt: {},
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

/** What a colony sees of one window. */
export type EventStatus = {
    eventId: string;
    templateId: string;
    startsAt: Date;
    endsAt: Date;
    claimEndsAt: Date;
    state: EventState;
    points: number;
    /** Whether the colony meets the template's `requires` now; facts score only while it does. */
    eligible: boolean;
    unmet: Array<Requirement>;
    tiers: Array<TierStatus>;
    /** The colony's current alliance's points and tiers; null outside an alliance. */
    alliance: { allianceId: string; points: number; tiers: Array<TierStatus> } | null;
};

/** The window's template, or undefined if the pack no longer has it (the window is then ignored). */
export function templateOf(pack: ContentPack, window: EventWindow): EventTemplate | undefined {
    return pack.events.find((template) => template.id === window.templateId);
}

/** When the claim period ends and unclaimed tiers are delivered instead. */
export function claimEndsAt(template: EventTemplate, window: EventWindow): Date {
    return addSeconds(window.endsAt, template.claimSeconds);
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
 * Scores a fact into every window of the colony that contains `occurredAt` and whose template's
 * `requires` the colony meets as it is now: settle calls this at the fact's moment, with every
 * earlier completion applied. A fact of a colony in an alliance (or group) also scores for it.
 */
export function recordEventFact(pack: ContentPack, colony: Colony, fact: Fact) {
    const contributions: Array<EventContribution> = [];
    const events = colony.events.map((progress) => {
        const { window } = progress;
        const template = templateOf(pack, window);
        const inWindow = fact.occurredAt >= window.startsAt && fact.occurredAt < window.endsAt;

        if (!template || !inWindow || unmetRequirements(colony, template.requires).length > 0) {
            return progress;
        }

        const points = scoreFact(template, fact);
        const alliance = scoreScope(fact.allianceId, template, fact, "alliance");
        const group = scoreScope(fact.groupId, template, fact, "group");
        if (points === 0 && !alliance && !group) {
            return progress;
        }

        contributions.push({ windowId: window.id, personalPoints: points, alliance, group });
        const allianceGiven = give(
            { points: progress.alliancePoints, reachedAt: progress.allianceReachedAt },
            alliance,
            fact.occurredAt
        );
        const groupGiven = give(
            { points: progress.groupPoints, reachedAt: progress.groupReachedAt },
            group,
            fact.occurredAt
        );

        return {
            ...progress,
            points: progress.points + points,
            reachedAt: points > 0 ? fact.occurredAt : progress.reachedAt,
            alliancePoints: allianceGiven.points,
            allianceReachedAt: allianceGiven.reachedAt,
            groupPoints: groupGiven.points,
            groupReachedAt: groupGiven.reachedAt,
        };
    });

    return { colony: { ...colony, events }, contributions };
}

/** Removes saved contributions. The caller supplies only unfinalised windows. */
export function retractEventPoints(
    colony: Colony,
    contributions: Array<EventContribution>
): Colony {
    const byWindow = new Map(contributions.map((entry) => [entry.windowId, entry]));
    const events = colony.events.map((progress) => {
        const contribution = byWindow.get(progress.window.id);
        return contribution
            ? {
                  ...progress,
                  points: Math.max(0, progress.points - contribution.personalPoints),
                  alliancePoints: subtractGiven(progress.alliancePoints, contribution.alliance),
                  groupPoints: subtractGiven(progress.groupPoints, contribution.group),
              }
            : progress;
    });
    return { ...colony, events };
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
export function clawBackEventTiers(colony: Colony, scores: Array<EventTierScore>): RewardClawback {
    const credits: Array<CountRewardCredit> = [];
    const events = colony.events.map((progress) => {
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
        ? clawBackRewards({ ...colony, events }, credits)
        : { colony, unrecoveredItems: {} };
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

/** Points given to alliances (or groups) by id, and when each last rose. */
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
 * An alliance's points in `window`: its frozen total once the window is finalised, else what
 * `others` (every other colony) gave it plus what the colony's own facts gave it.
 */
export function alliancePointsIn(
    colony: Colony,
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

    const theirs = entries.reduce((total, entry) => total + entry.points, 0);

    return theirs + (progressOf(colony, window).alliancePoints[allianceId] ?? 0);
}

/**
 * What a colony sees of `window` at `now`. `others` are other colonies' alliance points (see
 * alliancePointsIn); the alliance part is for the colony's alliance now.
 */
export function eventStatus(
    pack: ContentPack,
    colony: Colony,
    window: EventWindow,
    now: Date,
    others: Array<AlliancePoints> = []
): EventStatus {
    const template = templateOf(pack, window);
    if (!template) {
        throw EventErrors.UNKNOWN_EVENT(`event ${window.id} has no template`);
    }

    const progress = progressOf(colony, window);
    const unmet = unmetRequirements(colony, template.requires);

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
        alliance: allianceStatus(colony, template, window, now, others),
    };
}

function allianceStatus(
    colony: Colony,
    template: EventTemplate,
    window: EventWindow,
    now: Date,
    others: Array<AlliancePoints>
): EventStatus["alliance"] {
    const allianceId = allianceAt(colony.memberships, colony.id, now);
    if (allianceId === null) {
        return null;
    }

    const points = alliancePointsIn(colony, window, allianceId, others);
    const claimed = claimedIn(progressOf(colony, window), "alliance");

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

/** The result of crediting tiers: the colony and what was actually added (resources capped). */
export type TierCredit = RewardCredit;

/** Which tier list a claim is for, and other colonies' alliance points for an alliance claim. */
export type ClaimOptions = { scope?: TierScope; others?: Array<AlliancePoints> };

/**
 * Claims one reached tier of `window` for a colony already settled to `now`, crediting its reward
 * (resources up to the storage caps). An alliance tier is reached by the points of the colony's
 * alliance now, and each member claims its own copy.
 *
 * Throws `EVENT_NOT_STARTED` before the window starts, `EVENT_CLOSED` after its claim period,
 * `NOT_IN_ALLIANCE` for an alliance tier outside an alliance, `UNKNOWN_TIER` for a tier the
 * template doesn't have, `TIER_NOT_REACHED` below its points and `ALREADY_CLAIMED` for a tier the
 * colony has.
 */
export function claimEventTier(
    pack: ContentPack,
    colony: Colony,
    window: EventWindow,
    tier: number,
    now: Date,
    { scope = "personal", others = [] }: ClaimOptions = {}
): TierCredit {
    const state = eventState(pack, window, now);
    if (state === "upcoming") {
        throw EventErrors.EVENT_NOT_STARTED();
    }
    if (state === "closed") {
        throw EventErrors.EVENT_CLOSED();
    }

    const template = templateOf(pack, window)!;
    const progress = progressOf(colony, window);
    const allianceId = scope === "alliance" ? allianceAt(colony.memberships, colony.id, now) : null;
    if (scope === "alliance" && allianceId === null) {
        throw AllianceErrors.NOT_IN_ALLIANCE();
    }

    const tiers = scope === "alliance" ? template.allianceTiers : template.tiers;
    const points =
        allianceId === null
            ? progress.points
            : alliancePointsIn(colony, window, allianceId, others);
    if (!Number.isInteger(tier) || tier < 0 || tier >= tiers.length) {
        throw EventErrors.UNKNOWN_TIER(`event ${window.templateId} has no tier ${tier}`);
    }
    if (points < tiers[tier].points) {
        throw EventErrors.TIER_NOT_REACHED();
    }
    if (claimedIn(progress, scope).includes(tier)) {
        throw EventErrors.ALREADY_CLAIMED();
    }

    return creditTiers(pack, colony, progress, [
        { scope, tier, allianceId, definition: tiers[tier] },
    ]);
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
 * tiers are those of the colony's alliance at that moment, by its points in `others` plus the
 * colony's own. Runs once: the progress is marked delivered.
 */
export function deliverEvent(
    pack: ContentPack,
    colony: Colony,
    windowId: string,
    others: Array<AlliancePoints> = []
): Colony {
    const progress = colony.events.find((entry) => entry.window.id === windowId)!;
    const template = templateOf(pack, progress.window);
    if (progress.delivered || !template) {
        return colony;
    }

    const at = claimEndsAt(template, progress.window);
    const allianceId = allianceAt(colony.memberships, colony.id, at);
    const alliancePoints =
        allianceId === null ? 0 : alliancePointsIn(colony, progress.window, allianceId, others);
    const due = dueTiers(template.tiers, progress.points, claimedIn(progress, "personal"));
    const allianceDue =
        allianceId === null
            ? []
            : dueTiers(template.allianceTiers, alliancePoints, claimedIn(progress, "alliance"));
    const credited = creditTiers(pack, colony, { ...progress, delivered: true }, [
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
        return credited.colony;
    }

    const reports = fileReport(credited.colony.reports, {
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

    return { ...credited.colony, reports };
}

/** The colony's progress in `window`, or none yet. */
function progressOf(colony: Colony, window: EventWindow): EventProgress {
    return colony.events.find((entry) => entry.window.id === window.id) ?? emptyProgress(window);
}

type TierAward = Omit<EventClaim, "credit"> & { definition: EventTier };

function creditTiers(
    pack: ContentPack,
    colony: Colony,
    progress: EventProgress,
    awards: Array<TierAward>
): TierCredit {
    const claims = [...progress.claims];
    let credit: RewardCredit = { colony, resources: {}, debtPaid: {}, items: {} };
    for (const { definition, ...claim } of awards) {
        const { colony: paid, ...applied } = creditRewards(pack, credit.colony, [
            definition.reward,
        ]);
        claims.push({ ...claim, credit: { ...applied, target: definition.points } });
        credit = {
            colony: paid,
            resources: addAmounts(credit.resources, applied.resources),
            debtPaid: addAmounts(credit.debtPaid, applied.debtPaid),
            items: addAmounts(credit.items, applied.items),
        };
    }

    const updated = { ...progress, claims };
    const known = colony.events.some((entry) => entry.window.id === progress.window.id);
    const events = known
        ? colony.events.map((entry) => (entry.window.id === progress.window.id ? updated : entry))
        : [...colony.events, updated];

    return { ...credit, colony: { ...credit.colony, events } };
}

/** What an operator asks for when scheduling a window; `endsAt` defaults to start + duration. */
export type WindowRequest = { templateId: string; startsAt: Date; endsAt?: Date };

/**
 * A new one-off window of a pack template. It may not start in the past: a colony settled past
 * `startsAt` before the window existed could no longer score facts from then.
 *
 * Throws `UNKNOWN_EVENT_TEMPLATE` for a template the pack doesn't have, and `INVALID_EVENT_WINDOW`
 * when it starts before `now` or doesn't end after it starts.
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

    const endsAt = request.endsAt ?? addSeconds(request.startsAt, template.durationSeconds);
    if (request.startsAt < now) {
        throw EventErrors.INVALID_EVENT_WINDOW("a window can't start in the past");
    }
    if (endsAt <= request.startsAt) {
        throw EventErrors.INVALID_EVENT_WINDOW("a window must end after it starts");
    }

    return { id, templateId: template.id, startsAt: request.startsAt, endsAt, createdAt: now };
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
