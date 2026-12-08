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

/** Per-second rates and storage caps implied by the current building levels. */
export function economy(
    pack: ContentPack,
    buildings: Record<string, number>
): { ratePerSecond: Amounts; caps: Amounts } {
    const ratePerSecond: Amounts = {};
    const caps: Amounts = {};
    for (const r of pack.resources) {
        ratePerSecond[r.id] = 0;
        caps[r.id] = r.baseStorage;
    }
    for (const b of pack.buildings) {
        const level = buildings[b.id] ?? 0;
        if (level === 0) {
            continue;
        }
        const def = b.levels[level - 1];
        for (const [rid, perHour] of Object.entries(def.productionPerHour)) {
            ratePerSecond[rid] += perHour / 3600;
        }
        for (const [rid, cap] of Object.entries(def.storage)) {
            caps[rid] += cap;
        }
    }
    return { ratePerSecond, caps };
}

/** stored + rate × elapsed, capped. Amounts already above the cap are kept, never reduced. */
export function accrue(
    stored: Amounts,
    ratePerSecond: Amounts,
    caps: Amounts,
    seconds: number
): Amounts {
    return mapValues(stored, (amount, rid) => {
        const cap = caps[rid] ?? Infinity;
        return amount >= cap
            ? amount
            : Math.min(cap, amount + (ratePerSecond[rid] ?? 0) * Math.max(0, seconds));
    });
}

function advance(pack: ContentPack, colony: Colony, to: Date): Colony {
    const { ratePerSecond, caps } = economy(pack, colony.buildings);
    const seconds = (to.getTime() - colony.resourcesAt.getTime()) / 1000;
    return {
        ...colony,
        resources: accrue(colony.resources, ratePerSecond, caps, seconds),
        resourcesAt: to,
    };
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
