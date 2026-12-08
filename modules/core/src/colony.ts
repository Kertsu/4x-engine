import { mapValues } from "es-toolkit";

import type { ContentPack } from "./content.js";
import { defineErrors } from "./errors.js";

export const ColonyErrors = defineErrors({
    COLONY_LIMIT_REACHED: "conflict",
    UNKNOWN_BUILDING: "invalid",
    MAX_LEVEL_REACHED: "conflict",
    QUEUE_BUSY: "conflict",
    INSUFFICIENT_RESOURCES: "conflict",
    PREREQUISITE_NOT_MET: "conflict",
});

export const TrainingErrors = defineErrors({
    UNKNOWN_UNIT: "invalid",
    INVALID_COUNT: "invalid",
    TRAINING_BUSY: "conflict",
    TRAINING_BUILDING_NOT_BUILT: "conflict",
    TRAINING_CAPACITY_EXCEEDED: "conflict",
});

export type Amounts = Record<string, number>;

export type BuildJob = {
    buildingId: string;
    targetLevel: number;
    startedAt: Date;
    endsAt: Date;
};

/** Trains `count` units at once; they all arrive at endsAt. */
export type TrainingJob = {
    unitId: string;
    count: number;
    startedAt: Date;
    endsAt: Date;
};

/** Persisted colony snapshot. Resources are exact as of resourcesAt; everything later is derived. */
export type Colony = {
    id: string;
    accountId: string;
    resources: Amounts;
    resourcesAt: Date;
    buildings: Record<string, number>;
    buildQueue: BuildJob | null;
    units: Record<string, number>;
    trainingQueue: TrainingJob | null;
    version: number;
};

export function foundColony(
    pack: ContentPack,
    ids: { id: string; accountId: string },
    now: Date
): Colony {
    return {
        ...ids,
        resources: Object.fromEntries(pack.resources.map((r) => [r.id, r.starting])),
        resourcesAt: now,
        buildings: Object.fromEntries(pack.buildings.map((b) => [b.id, b.startingLevel])),
        buildQueue: null,
        units: {},
        trainingQueue: null,
        version: 0,
    };
}

/** Amounts closer than this to 0 or to a cap are snapped, so float error never leaves dust. */
const EPSILON = 1e-9;

function levelDefs(pack: ContentPack, buildings: Record<string, number>) {
    return pack.buildings.flatMap((b) => {
        const level = buildings[b.id] ?? 0;
        return level === 0 ? [] : [b.levels[level - 1]];
    });
}

/** Storage caps implied by the current building levels. */
export function capsFor(pack: ContentPack, buildings: Record<string, number>): Amounts {
    const caps: Amounts = Object.fromEntries(pack.resources.map((r) => [r.id, r.baseStorage]));
    for (const def of levelDefs(pack, buildings)) {
        for (const [rid, cap] of Object.entries(def.storage)) {
            caps[rid] += cap;
        }
    }
    return caps;
}

/**
 * Net per-second rates and caps for the given levels and current amounts.
 *
 * A building that consumes inputs runs all or nothing. It stops when an input is empty and would
 * keep falling, or when every resource it produces is at its cap and would keep rising. A stopped
 * processor neither consumes nor produces, so a full store never wastes inputs. Stopping one
 * building only raises the net rate of its inputs, so the loop deactivates at most once per
 * building.
 */
export function economy(
    pack: ContentPack,
    buildings: Record<string, number>,
    resources: Amounts
): { ratePerSecond: Amounts; caps: Amounts } {
    const caps = capsFor(pack, buildings);
    const defs = levelDefs(pack, buildings);
    const active = defs.map(() => true);
    const net = () => {
        const rate: Amounts = Object.fromEntries(pack.resources.map((r) => [r.id, 0]));
        defs.forEach((def, i) => {
            if (!active[i]) {
                return;
            }
            for (const [rid, perHour] of Object.entries(def.productionPerHour)) {
                rate[rid] += perHour / 3600;
            }
            for (const [rid, perHour] of Object.entries(def.consumptionPerHour)) {
                rate[rid] -= perHour / 3600;
            }
        });
        return rate;
    };
    let rate = net();
    for (let changed = true; changed;) {
        changed = false;
        defs.forEach((def, i) => {
            const inputs = Object.keys(def.consumptionPerHour);
            if (!active[i] || inputs.length === 0) {
                return;
            }
            const outputs = Object.keys(def.productionPerHour);
            const starved = inputs.some((rid) => (resources[rid] ?? 0) <= 0 && rate[rid] < 0);
            const full =
                outputs.length > 0 &&
                outputs.every((rid) => (resources[rid] ?? 0) >= caps[rid] && rate[rid] > 0);
            if (starved || full) {
                active[i] = false;
                changed = true;
                rate = net();
            }
        });
    }
    return { ratePerSecond: rate, caps };
}

/**
 * Applies constant rates for `seconds`. Rising amounts stop at the cap (amounts already above it
 * are kept, never reduced by the cap); falling amounts stop at 0.
 */
export function accrue(
    stored: Amounts,
    ratePerSecond: Amounts,
    caps: Amounts,
    seconds: number
): Amounts {
    const s = Math.max(0, seconds);
    return mapValues(stored, (amount, rid) => {
        const rate = ratePerSecond[rid] ?? 0;
        const cap = caps[rid] ?? Infinity;
        if (rate > 0) {
            if (amount >= cap) {
                return amount;
            }
            const next = amount + rate * s;
            return next >= cap - EPSILON ? cap : next;
        }
        const next = amount + rate * s;
        return next <= EPSILON ? 0 : next;
    });
}

/** Seconds until some resource empties or fills at these rates, or Infinity. */
function nextEvent(resources: Amounts, ratePerSecond: Amounts, caps: Amounts): number {
    let soonest = Infinity;
    for (const [rid, amount] of Object.entries(resources)) {
        const rate = ratePerSecond[rid] ?? 0;
        const cap = caps[rid] ?? Infinity;
        if (rate < 0 && amount > 0) {
            soonest = Math.min(soonest, amount / -rate);
        } else if (rate > 0 && amount < cap) {
            soonest = Math.min(soonest, (cap - amount) / rate);
        }
    }
    return soonest;
}

/**
 * Production in segments: rates are constant until a resource empties or fills, so settle up to
 * that moment, recompute the rates and repeat. Each step empties or fills at least one resource,
 * and the guard only protects against a pack that somehow oscillates.
 */
function advance(pack: ContentPack, colony: Colony, to: Date): Colony {
    let resources = colony.resources;
    let at = colony.resourcesAt.getTime();
    const end = to.getTime();
    for (let step = 0; at < end && step < 1000; step++) {
        const { ratePerSecond, caps } = economy(pack, colony.buildings, resources);
        const seconds = Math.min((end - at) / 1000, nextEvent(resources, ratePerSecond, caps));
        resources = accrue(resources, ratePerSecond, caps, seconds);
        at = Math.min(end, at + seconds * 1000);
    }
    return { ...colony, resources, resourcesAt: to };
}

/** A queued job that finishes at `at` and changes the colony when it does. */
type Completion = { at: Date; apply: (c: Colony) => Colony };

function dueCompletions(c: Colony, now: Date): Completion[] {
    const due: Completion[] = [];
    const build = c.buildQueue;
    if (build && build.endsAt <= now) {
        due.push({
            at: build.endsAt,
            apply: (x) => ({
                ...x,
                buildings: { ...x.buildings, [build.buildingId]: build.targetLevel },
                buildQueue: null,
            }),
        });
    }
    const training = c.trainingQueue;
    if (training && training.endsAt <= now) {
        due.push({
            at: training.endsAt,
            apply: (x) => ({
                ...x,
                units: {
                    ...x.units,
                    [training.unitId]: (x.units[training.unitId] ?? 0) + training.count,
                },
                trainingQueue: null,
            }),
        });
    }
    return due.toSorted((a, b) => a.at.getTime() - b.at.getTime());
}

/**
 * Lazily brings a colony to `now`: finished jobs are applied in time order, and production runs
 * at the rates in force between them, so a finished build changes rates from its endsAt onward.
 */
export function settle(pack: ContentPack, colony: Colony, now: Date): Colony {
    let c = colony;
    for (const job of dueCompletions(colony, now)) {
        c = job.apply(job.at > c.resourcesAt ? advance(pack, c, job.at) : c);
    }
    return now > c.resourcesAt ? advance(pack, c, now) : c;
}

function requireLevels(
    buildings: Record<string, number>,
    requires: { buildingId: string; level: number }[]
) {
    for (const req of requires) {
        if ((buildings[req.buildingId] ?? 0) < req.level) {
            throw ColonyErrors.PREREQUISITE_NOT_MET(
                `requires ${req.buildingId} level ${req.level}`
            );
        }
    }
}

/** Returns resources minus `times` × cost, or throws INSUFFICIENT_RESOURCES. */
function deduct(resources: Amounts, cost: Amounts, times = 1): Amounts {
    const next = { ...resources };
    for (const [rid, amount] of Object.entries(cost)) {
        const total = amount * times;
        if ((next[rid] ?? 0) < total) {
            throw ColonyErrors.INSUFFICIENT_RESOURCES(`not enough ${rid}`);
        }
        next[rid] = next[rid] - total;
    }
    return next;
}

/** Starts an upgrade on a settled colony: validates, deducts the cost and occupies the queue. */
export function startUpgrade(
    pack: ContentPack,
    colony: Colony,
    buildingId: string,
    now: Date
): Colony {
    const c = settle(pack, colony, now);
    const def = pack.buildings.find((b) => b.id === buildingId);
    if (!def) {
        throw ColonyErrors.UNKNOWN_BUILDING(`unknown building "${buildingId}"`);
    }
    if (c.buildQueue) {
        throw ColonyErrors.QUEUE_BUSY();
    }
    const targetLevel = (c.buildings[buildingId] ?? 0) + 1;
    const level = def.levels[targetLevel - 1];
    if (!level) {
        throw ColonyErrors.MAX_LEVEL_REACHED();
    }
    requireLevels(c.buildings, level.requires);
    return {
        ...c,
        resources: deduct(c.resources, level.cost),
        buildQueue: {
            buildingId,
            targetLevel,
            startedAt: now,
            endsAt: new Date(now.getTime() + level.buildSeconds * 1000),
        },
    };
}

/** Starts training on a settled colony: validates, deducts count × cost and occupies the queue. */
export function startTraining(
    pack: ContentPack,
    colony: Colony,
    unitId: string,
    count: number,
    now: Date
): Colony {
    const c = settle(pack, colony, now);
    const def = pack.units.find((u) => u.id === unitId);
    if (!def) {
        throw TrainingErrors.UNKNOWN_UNIT(`unknown unit "${unitId}"`);
    }
    if (!Number.isInteger(count) || count < 1) {
        throw TrainingErrors.INVALID_COUNT();
    }
    if (c.trainingQueue) {
        throw TrainingErrors.TRAINING_BUSY();
    }
    if ((c.buildings[def.trainedIn] ?? 0) < 1) {
        throw TrainingErrors.TRAINING_BUILDING_NOT_BUILT(`requires ${def.trainedIn}`);
    }
    const capacity = pack.buildings.find((b) => b.id === def.trainedIn)?.levels[
        c.buildings[def.trainedIn] - 1
    ]?.trainCapacity;
    if (capacity !== undefined && count > capacity) {
        throw TrainingErrors.TRAINING_CAPACITY_EXCEEDED(
            `${def.trainedIn} trains at most ${capacity} per job`
        );
    }
    requireLevels(c.buildings, def.requires);
    return {
        ...c,
        resources: deduct(c.resources, def.trainCost, count),
        trainingQueue: {
            unitId,
            count,
            startedAt: now,
            endsAt: new Date(now.getTime() + count * def.trainSeconds * 1000),
        },
    };
}
