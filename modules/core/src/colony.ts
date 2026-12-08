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

export type Amounts = Record<string, number>;

export type BuildJob = {
    buildingId: string;
    targetLevel: number;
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

/**
 * Lazily brings a colony to `now`: production runs at the old rates until a pending build
 * finishes, the build is applied, then production continues at the new rates.
 */
export function settle(pack: ContentPack, colony: Colony, now: Date): Colony {
    let c = colony;
    const job = c.buildQueue;
    if (job && job.endsAt <= now) {
        c = advance(pack, c, job.endsAt);
        c = {
            ...c,
            buildings: { ...c.buildings, [job.buildingId]: job.targetLevel },
            buildQueue: null,
        };
    }
    return now > c.resourcesAt ? advance(pack, c, now) : c;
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
    for (const req of level.requires) {
        if ((c.buildings[req.buildingId] ?? 0) < req.level) {
            throw ColonyErrors.PREREQUISITE_NOT_MET(
                `requires ${req.buildingId} level ${req.level}`
            );
        }
    }

    const resources = { ...c.resources };
    for (const [rid, amount] of Object.entries(level.cost)) {
        if ((resources[rid] ?? 0) < amount) {
            throw ColonyErrors.INSUFFICIENT_RESOURCES(`not enough ${rid}`);
        }
        resources[rid] = resources[rid] - amount;
    }
    return {
        ...c,
        resources,
        buildQueue: {
            buildingId,
            targetLevel,
            startedAt: now,
            endsAt: new Date(now.getTime() + level.buildSeconds * 1000),
        },
    };
}
