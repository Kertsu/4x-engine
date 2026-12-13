import {
    activePerks,
    economy,
    formationsAt,
    grantsFor,
    hospitalFor,
    marchPhase,
    perkGrants,
    SECONDS_PER_HOUR,
    type Colony,
    type ContentPack,
    type Formation,
    type IncomingAttack,
    type March,
    type MarchPhase,
    type MarchResult,
    type Tile,
} from "@4x-engine/core";
import { mapValues } from "es-toolkit";

import { toRallyStatusView, type RallyStatusView } from "../rally/rally-view.js";
import {
    toGarrisonView,
    toReinforcingView,
    type OutboundReinforcementView,
    type ReinforcementView,
} from "../reinforcement/reinforcement-view.js";
import { toTimesView, type TimesView } from "../shared/time-view.js";

/** Rates are rounded to this many decimals per hour, to hide per-second float noise. */
const RATE_PRECISION = 1e6;

export type ResourceView = { amount: number; cap: number | null; perHour: number };

export type BuildJobView = TimesView & { buildingId: string; targetLevel: number };

export type UnitJobView = TimesView & { unitId: string; count: number };

export type ResearchJobView = TimesView & { researchId: string; targetLevel: number };

export type PerkView = TimesView & { itemId: string };

/** How many jobs each queue may run at once, from grants; `training` is per training building. */
export type QueueLimits = { build: number; training: number; research: number };

/** A march has either `spawnId`, `encounterId` and `level`, `targetColonyId`, or `nodeId`. */
export type MarchView = {
    id: string;
    spawnId: string | null;
    encounterId: string | null;
    level: number | null;
    targetColonyId: string | null;
    nodeId: string | null;
    rallyId?: string;
    launchAt?: string;
    target: Tile;
    army: Record<string, number>;
    phase: MarchPhase;
    startedAt: string;
    arrivesAt: string;
    returnsAt: string;
    /**
     * Null until the march reaches its spawn, or leaves its node. While it gathers,
     * `returnsAt` is an estimate that a fight or a recall can change.
     */
    result: MarchResult | null;
};

export type IncomingAttackView =
    | { marchId: string; attackerColonyId: string; arrivesAt: string }
    | RallyStatusView;

/** The colony as a client sees it, settled to `now`. */
export type ColonyView = {
    id: string;
    asOf: string;
    /** The colony's anchor (top-left) tile; it covers `size` × `size` tiles from there. */
    position: Tile;
    size: number;
    /** The role (account class) picked, or null. */
    role: string | null;
    resources: Record<string, ResourceView>;
    debt: Record<string, number>;
    buildings: Record<string, number>;
    /** Running jobs, oldest first; `queueLimits.build` may run at once. */
    buildQueue: Array<BuildJobView>;
    units: Record<string, number>;
    /** Wounded units in the hospital, and how many it holds in all (0 without one). */
    wounded: Record<string, number>;
    hospitalCapacity: number;
    /** At most one job: wounded units healing, back in `units` at endsAt. */
    healQueue: Array<UnitJobView>;
    trainingQueue: Array<UnitJobView>;
    /** Finished research levels by research id. */
    research: Record<string, number>;
    researchQueue: Array<ResearchJobView>;
    /** Inventory: `{ itemId: count }`. */
    items: Record<string, number>;
    /** Perks active now. */
    perks: Array<PerkView>;
    queueLimits: QueueLimits;
    /** Oldest first: marches out now, then the last few returned ones as battle reports. */
    marches: Array<MarchView>;
    /** Attacks on the colony still on their way, soonest first. */
    incoming: Array<IncomingAttackView>;
    /** One per march slot (`marchLimit`); units in `defends` slots guard the colony at home. */
    formations: Array<Formation>;
    /** How many marches may be out at once. */
    marchLimit: number;
    /** Most units in total one march may carry; null means no cap. */
    marchSize: number | null;
    /** Allied troops travelling to or stationed at the colony, one entry per ally. */
    garrison: Array<ReinforcementView>;
    /** The colony's troops sent to allies, until they are home. */
    reinforcing: Array<OutboundReinforcementView>;
};

export function toColonyView(pack: ContentPack, colony: Colony): ColonyView {
    const asOf = colony.resourcesAt;
    const { ratePerSecond, caps } = economy(pack, colony.buildings, colony.resources, colony.debt);
    const grants = grantsFor(pack, colony, perkGrants(pack, colony, asOf));

    return {
        id: colony.id,
        asOf: asOf.toISOString(),
        position: colony.position,
        size: pack.map.colonySize,
        role: colony.role,
        debt: colony.debt,
        resources: mapValues(colony.resources, (amount, resourceId) => ({
            amount: Math.floor(amount),
            cap: caps[resourceId] === Infinity ? null : (caps[resourceId] ?? 0),
            // Net of consumption for the buildings running now.
            perHour:
                Math.round((ratePerSecond[resourceId] ?? 0) * SECONDS_PER_HOUR * RATE_PRECISION) /
                RATE_PRECISION,
        })),
        buildings: colony.buildings,
        buildQueue: colony.buildQueue.map((job) => ({
            buildingId: job.buildingId,
            targetLevel: job.targetLevel,
            ...toTimesView(job),
        })),
        units: colony.units,
        wounded: colony.wounded,
        hospitalCapacity: hospitalFor(pack, colony.buildings).capacity,
        healQueue: colony.healQueue.map((job) => ({
            unitId: job.unitId,
            count: job.count,
            ...toTimesView(job),
        })),
        trainingQueue: colony.trainingQueue.map((job) => ({
            unitId: job.unitId,
            count: job.count,
            ...toTimesView(job),
        })),
        research: colony.research,
        researchQueue: colony.researchQueue.map((job) => ({
            researchId: job.researchId,
            targetLevel: job.targetLevel,
            ...toTimesView(job),
        })),
        items: colony.items,
        perks: activePerks(colony, asOf).map((perk) => ({
            itemId: perk.itemId,
            ...toTimesView(perk),
        })),
        queueLimits: {
            build: grants.buildQueues,
            training: grants.trainingQueues,
            research: grants.researchQueues,
        },
        marches: colony.marches.map((march) => toMarchView(march, asOf)),
        incoming: colony.incoming
            .filter((attack) => !attack.result)
            .toSorted((left, right) => left.arrivesAt.getTime() - right.arrivesAt.getTime())
            .flatMap(toIncomingAttackViews),
        formations: formationsAt(pack, colony, asOf),
        marchLimit: grants.marches,
        marchSize: grants.marchSize,
        garrison: toGarrisonView(colony, asOf),
        reinforcing: toReinforcingView(colony, asOf),
    };
}

function toMarchView(march: March, asOf: Date): MarchView {
    return {
        id: march.id,
        spawnId: march.spawnId,
        encounterId: march.encounterId,
        level: march.level,
        targetColonyId: march.targetColonyId,
        nodeId: march.nodeId,
        ...(march.rally && {
            rallyId: march.rally.id,
            launchAt: march.rally.launchAt.toISOString(),
        }),
        target: march.target,
        army: march.army,
        phase: marchPhase(march, asOf),
        startedAt: march.startedAt.toISOString(),
        arrivesAt: march.arrivesAt.toISOString(),
        returnsAt: march.returnsAt.toISOString(),
        result: march.result,
    };
}

function toIncomingAttackViews(attack: IncomingAttack): Array<IncomingAttackView> {
    if ("rallyId" in attack) {
        return attack.rallyStatus ? [toRallyStatusView(attack.rallyStatus)] : [];
    }
    return [
        {
            marchId: attack.marchId,
            attackerColonyId: attack.attackerColonyId,
            arrivesAt: attack.arrivesAt.toISOString(),
        },
    ];
}
