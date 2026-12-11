import { AllianceErrors } from "../alliance/alliance-errors.js";
import { allianceAt } from "../alliance/alliance.js";
import type { Colony } from "../colony/colony.js";
import { addCapped } from "../colony/economy.js";
import { addItems } from "../colony/inventory.js";
import { unmetRequirements, type Requirement } from "../colony/requirements.js";
import type { ContentPack, EventRule, EventTemplate, EventTier } from "../content/content-pack.js";
import { fileReport } from "../report/report.js";
import type { Amounts } from "../shared/amounts.js";
import { addSeconds } from "../shared/time.js";
import { EventErrors } from "./event-errors.js";
import type { Fact } from "./fact.js";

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

/**
 * A colony's standing in one window: its points, the tiers it has (claimed or been delivered),
 * and whether the delivery after the claim period has run.
 */
export type EventProgress = {
    window: EventWindow;
    points: number;
    /** When `points` last rose (the moment of the last fact that scored), so ties rank by it. */
    reachedAt: Date | null;
    /** Tier indexes, ascending. */
    claimedTiers: number[];
    delivered: boolean;
    /**
     * What this colony's facts gave each alliance it was in when they landed, by alliance id, so
     * points stay with the old alliance after a transfer.
     */
    alliancePoints: Record<string, number>;
    /** When this colony's facts last gave each alliance points, by alliance id. */
    allianceReachedAt: Record<string, Date>;
    /** Alliance tier indexes this colony has (its own copy of each), ascending. */
    allianceClaimedTiers: number[];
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
        claimedTiers: [],
        delivered: false,
        alliancePoints: {},
        allianceReachedAt: {},
        allianceClaimedTiers: [],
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
    unmet: Requirement[];
    tiers: TierStatus[];
    /** The colony's current alliance's points and tiers; null outside an alliance. */
    alliance: { allianceId: string; points: number; tiers: TierStatus[] } | null;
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
    return template.rules
        .filter((rule) => rule.on === fact.kind && matches(rule, fact))
        .reduce((total, rule) => {
            const coefficient = rule.scopes[scope] ?? template.scopes[scope] ?? 1;

            return total + Math.floor(rulePoints(rule, fact) * coefficient);
        }, 0);
}

function matches(rule: EventRule, fact: Fact): boolean {
    return Object.entries(rule.where).every(([key, filter]) => {
        const value = fact.attributes[key];

        if (Array.isArray(filter)) {
            return filter.includes(value);
        }
        if (typeof filter === "object") {
            return (
                typeof value === "number" &&
                (filter.min === undefined || value >= filter.min) &&
                (filter.max === undefined || value <= filter.max)
            );
        }

        return value === filter;
    });
}

function rulePoints(rule: EventRule, fact: Fact): number {
    if (typeof rule.points === "number") {
        return rule.points;
    }

    const counted = Number(fact.attributes[rule.points.per]);

    return Math.floor(counted / rule.points.each) * rule.points.points;
}

/**
 * Scores a fact into every window of the colony that contains `occurredAt` and whose template's
 * `requires` the colony meets as it is now: settle calls this at the fact's moment, with every
 * earlier completion applied. A fact of a colony in an alliance (or group) also scores for it.
 */
export function recordFact(pack: ContentPack, colony: Colony, fact: Fact): Colony {
    const events = colony.events.map((progress) => {
        const { window } = progress;
        const template = templateOf(pack, window);
        const inWindow = fact.occurredAt >= window.startsAt && fact.occurredAt < window.endsAt;

        if (!template || !inWindow || unmetRequirements(colony, template.requires).length > 0) {
            return progress;
        }

        const points = scoreFact(template, fact);
        const alliance = give(
            { points: progress.alliancePoints, reachedAt: progress.allianceReachedAt },
            fact.allianceId,
            template,
            fact,
            "alliance"
        );
        const group = give(
            { points: progress.groupPoints, reachedAt: progress.groupReachedAt },
            fact.groupId,
            template,
            fact,
            "group"
        );

        return {
            ...progress,
            points: progress.points + points,
            reachedAt: points > 0 ? fact.occurredAt : progress.reachedAt,
            alliancePoints: alliance.points,
            allianceReachedAt: alliance.reachedAt,
            groupPoints: group.points,
            groupReachedAt: group.reachedAt,
        };
    });

    return { ...colony, events };
}

/** Points given to alliances (or groups) by id, and when each last rose. */
type Given = { points: Record<string, number>; reachedAt: Record<string, Date> };

/**
 * `given` plus what `fact` scores in `scope` for `id`, reached at the fact's moment when it
 * scores; unchanged when `id` is null.
 */
function give(
    given: Given,
    id: string | null,
    template: EventTemplate,
    fact: Fact,
    scope: EventScope
): Given {
    if (id === null) {
        return given;
    }

    const points = scoreFact(template, fact, scope);

    return {
        points: { ...given.points, [id]: (given.points[id] ?? 0) + points },
        reachedAt: points > 0 ? { ...given.reachedAt, [id]: fact.occurredAt } : given.reachedAt,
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
    others: AlliancePoints[]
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
    others: AlliancePoints[] = []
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
        tiers: tierStatuses(template.tiers, progress.points, progress.claimedTiers),
        alliance: allianceStatus(colony, template, window, now, others),
    };
}

function allianceStatus(
    colony: Colony,
    template: EventTemplate,
    window: EventWindow,
    now: Date,
    others: AlliancePoints[]
): EventStatus["alliance"] {
    const allianceId = allianceAt(colony.memberships, colony.id, now);
    if (allianceId === null) {
        return null;
    }

    const points = alliancePointsIn(colony, window, allianceId, others);
    const claimed = progressOf(colony, window).allianceClaimedTiers;

    return { allianceId, points, tiers: tierStatuses(template.allianceTiers, points, claimed) };
}

function tierStatuses(tiers: EventTier[], points: number, claimed: number[]): TierStatus[] {
    return tiers.map((tier, index) => ({
        points: tier.points,
        reward: tier.reward,
        reached: points >= tier.points,
        claimed: claimed.includes(index),
    }));
}

/** The result of crediting tiers: the colony and what was actually added (resources capped). */
export type TierCredit = { colony: Colony; resources: Amounts; items: Record<string, number> };

/** Which tier list a claim is for, and other colonies' alliance points for an alliance claim. */
export type ClaimOptions = { scope?: TierScope; others?: AlliancePoints[] };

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

    return creditTiers(pack, colony, progress, template, { [scope]: [tier] });
}

function claimedIn(progress: EventProgress, scope: TierScope): number[] {
    return scope === "alliance" ? progress.allianceClaimedTiers : progress.claimedTiers;
}

/** Indexes of `tiers` reached at `points` and not in `claimed`. */
function dueTiers(tiers: EventTier[], points: number, claimed: number[]): number[] {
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
    others: AlliancePoints[] = []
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
    const due = dueTiers(template.tiers, progress.points, progress.claimedTiers);
    const allianceDue =
        allianceId === null
            ? []
            : dueTiers(template.allianceTiers, alliancePoints, progress.allianceClaimedTiers);
    const credited = creditTiers(pack, colony, { ...progress, delivered: true }, template, {
        personal: due,
        alliance: allianceDue,
    });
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

const ascending = (left: number, right: number) => left - right;

function creditTiers(
    pack: ContentPack,
    colony: Colony,
    progress: EventProgress,
    template: EventTemplate,
    tiers: Partial<Record<TierScope, number[]>>
): TierCredit {
    const personal = tiers.personal ?? [];
    const alliance = tiers.alliance ?? [];
    const updated: EventProgress = {
        ...progress,
        claimedTiers: [...progress.claimedTiers, ...personal].toSorted(ascending),
        allianceClaimedTiers: [...progress.allianceClaimedTiers, ...alliance].toSorted(ascending),
    };
    const known = colony.events.some((entry) => entry.window.id === progress.window.id);
    const events = known
        ? colony.events.map((entry) => (entry.window.id === progress.window.id ? updated : entry))
        : [...colony.events, updated];

    return creditRewards(pack, { ...colony, events }, [
        ...personal.map((index) => template.tiers[index].reward),
        ...alliance.map((index) => template.allianceTiers[index].reward),
    ]);
}

/** Credits `rewards` to the colony: resources up to the storage caps, items in full. */
export function creditRewards(
    pack: ContentPack,
    colony: Colony,
    rewards: EventTier["reward"][]
): TierCredit {
    const resources: Amounts = {};
    let items: Record<string, number> = {};
    for (const reward of rewards) {
        for (const [resourceId, amount] of Object.entries(reward.resources)) {
            resources[resourceId] = (resources[resourceId] ?? 0) + amount;
        }
        items = addItems(items, reward.items);
    }

    const capped = addCapped(pack, colony, resources);

    return {
        colony: { ...colony, resources: capped.resources, items: addItems(colony.items, items) },
        resources: capped.added,
        items,
    };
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
