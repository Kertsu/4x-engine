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

/**
 * A colony's standing in one window: its points, the tiers it has (claimed or been delivered),
 * and whether the delivery after the claim period has run.
 */
export type EventProgress = {
    window: EventWindow;
    points: number;
    /** Tier indexes, ascending. */
    claimedTiers: number[];
    delivered: boolean;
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
    tiers: { points: number; reward: EventTier["reward"]; reached: boolean; claimed: boolean }[];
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

/** The points one fact earns under `template`: the sum over every rule it matches. */
export function scoreFact(template: EventTemplate, fact: Fact): number {
    return template.rules
        .filter((rule) => rule.on === fact.kind && matches(rule, fact))
        .reduce((total, rule) => total + rulePoints(rule, fact), 0);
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
 * earlier completion applied.
 */
export function recordFact(pack: ContentPack, colony: Colony, fact: Fact): Colony {
    const events = colony.events.map((progress) => {
        const { window } = progress;
        const template = templateOf(pack, window);
        const inWindow = fact.occurredAt >= window.startsAt && fact.occurredAt < window.endsAt;

        if (!template || !inWindow || unmetRequirements(colony, template.requires).length > 0) {
            return progress;
        }

        return { ...progress, points: progress.points + scoreFact(template, fact) };
    });

    return { ...colony, events };
}

/** What a colony sees of `window` at `now`. */
export function eventStatus(
    pack: ContentPack,
    colony: Colony,
    window: EventWindow,
    now: Date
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
        tiers: template.tiers.map((tier, index) => ({
            points: tier.points,
            reward: tier.reward,
            reached: progress.points >= tier.points,
            claimed: progress.claimedTiers.includes(index),
        })),
    };
}

/** The result of crediting tiers: the colony and what was actually added (resources capped). */
export type TierCredit = { colony: Colony; resources: Amounts; items: Record<string, number> };

/**
 * Claims one reached tier of `window` for a colony already settled to `now`, crediting its reward
 * (resources up to the storage caps).
 *
 * Throws `EVENT_NOT_STARTED` before the window starts, `EVENT_CLOSED` after its claim period,
 * `UNKNOWN_TIER` for a tier the template doesn't have, `TIER_NOT_REACHED` below its points and
 * `ALREADY_CLAIMED` for a tier the colony has.
 */
export function claimEventTier(
    pack: ContentPack,
    colony: Colony,
    window: EventWindow,
    tier: number,
    now: Date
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
    if (!Number.isInteger(tier) || tier < 0 || tier >= template.tiers.length) {
        throw EventErrors.UNKNOWN_TIER(`event ${window.templateId} has no tier ${tier}`);
    }
    if (progress.points < template.tiers[tier].points) {
        throw EventErrors.TIER_NOT_REACHED();
    }
    if (progress.claimedTiers.includes(tier)) {
        throw EventErrors.ALREADY_CLAIMED();
    }

    return creditTiers(pack, colony, progress, template, [tier]);
}

/**
 * At `endsAt + claimSeconds`, credits every reached tier not yet claimed (resources up to the
 * caps) and files an `event.rewarded` report, id `event:<windowId>`, when there was any. Runs once:
 * the progress is marked delivered.
 */
export function deliverEvent(pack: ContentPack, colony: Colony, windowId: string): Colony {
    const progress = colony.events.find((entry) => entry.window.id === windowId)!;
    const template = templateOf(pack, progress.window);
    if (progress.delivered || !template) {
        return colony;
    }

    const due = template.tiers.flatMap((tier, index) =>
        progress.points >= tier.points && !progress.claimedTiers.includes(index) ? [index] : []
    );
    const credited = creditTiers(pack, colony, { ...progress, delivered: true }, template, due);
    if (due.length === 0) {
        return credited.colony;
    }

    const at = claimEndsAt(template, progress.window);
    const reports = fileReport(credited.colony.reports, {
        id: `event:${progress.window.id}`,
        type: "event.rewarded",
        at,
        payload: {
            eventId: progress.window.id,
            templateId: template.id,
            points: progress.points,
            tiers: due,
            reward: { resources: credited.resources, items: credited.items },
        },
    });

    return { ...credited.colony, reports };
}

/** The colony's progress in `window`, or none yet. */
function progressOf(colony: Colony, window: EventWindow): EventProgress {
    return (
        colony.events.find((entry) => entry.window.id === window.id) ?? {
            window,
            points: 0,
            claimedTiers: [],
            delivered: false,
        }
    );
}

function creditTiers(
    pack: ContentPack,
    colony: Colony,
    progress: EventProgress,
    template: EventTemplate,
    tiers: number[]
): TierCredit {
    const resources: Amounts = {};
    let items: Record<string, number> = {};
    for (const index of tiers) {
        const { reward } = template.tiers[index];
        for (const [resourceId, amount] of Object.entries(reward.resources)) {
            resources[resourceId] = (resources[resourceId] ?? 0) + amount;
        }
        items = addItems(items, reward.items);
    }

    const capped = addCapped(pack, colony, resources);
    const updated: EventProgress = {
        ...progress,
        claimedTiers: [...progress.claimedTiers, ...tiers].toSorted((left, right) => left - right),
    };
    const known = colony.events.some((entry) => entry.window.id === progress.window.id);
    const events = known
        ? colony.events.map((entry) => (entry.window.id === progress.window.id ? updated : entry))
        : [...colony.events, updated];

    return {
        colony: {
            ...colony,
            resources: capped.resources,
            items: addItems(colony.items, items),
            events,
        },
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
