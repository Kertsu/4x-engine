import {
    activePerks,
    beginnerProtectionAt,
    economy,
    formationsAt,
    grantsAt,
    hospitalFor,
    marchPhase,
    commanderLevel,
    ownedCommanders,
    retiredHoldings,
    SECONDS_PER_HOUR,
    slotLevels,
    slotsUnlocked,
    type Base,
    type BeginnerProtection,
    type ContentPack,
    type DropOpening,
    type Formation,
    type IncomingAttack,
    type March,
    type MarchPhase,
    type MarchResult,
    type RetiredHoldings,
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

/** What every running job shows; a speed-up names the job by its id. */
type JobView = TimesView & { id: string };

export type BuildJobView = JobView & { buildingId: string; slot: number; targetLevel: number };

export type UnitJobView = JobView & { unitId: string; count: number };

export type ResearchJobView = JobView & { researchId: string; targetLevel: number };

export type PerkView = TimesView & { itemId: string };

/** `maxLevel` is the highest level its stars allow; `xp` is its experience in all. */
export type CommanderView = {
    id: string;
    unlockedAt: string;
    level: number;
    maxLevel: number;
    xp: number;
    stars: number;
};

/** How many jobs each queue may run at once, from grants; `training` is per training building. */
export type QueueLimits = { build: number; training: number; research: number };

/** A march has either `spawnId`, `encounterId` and `level`, `targetBaseId`, or `nodeId`. */
export type MarchView = {
    id: string;
    spawnId: string | null;
    encounterId: string | null;
    level: number | null;
    targetBaseId: string | null;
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
    | { marchId: string; attackerBaseId: string; arrivesAt: string }
    | RallyStatusView;

/** What the owner sees of the base's beginner protection; see beginnerProtectionAt. */
export type BeginnerProtectionView = {
    active: boolean;
    endsAt: string;
    untilBuilding: BeginnerProtection["untilBuilding"];
    forfeitedAt: string | null;
};

/** The base as a client sees it, settled to `now`. */
export type BaseView = {
    id: string;
    /** The world the base belongs to, for good. */
    homeWorldId: string;
    /** The world whose map the base stands on: its home world unless it visits another. */
    mapWorldId: string;
    asOf: string;
    /** The base's anchor (top-left) tile on its map; it covers `size` × `size` tiles from it. */
    position: Tile;
    size: number;
    /** The role (account class) picked, or null. */
    role: string | null;
    resources: Record<string, ResourceView>;
    debt: Record<string, number>;
    /**
     * Every instance's level by building id, in slot order: one per slot of the pack, and any the
     * base built in slots the pack no longer has. 0 means not built.
     */
    buildings: Record<string, Array<number>>;
    /**
     * By building id, one entry per entry of `buildings`: whether that slot is built, or its
     * requirements for being built are met now.
     */
    slotsUnlocked: Record<string, Array<boolean>>;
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
    /** The commanders it owns, in the pack's order. */
    commanders: Array<CommanderView>;
    /** Null when the pack has none, or the base is from before foundings were recorded. */
    beginnerProtection: BeginnerProtectionView | null;
    queueLimits: QueueLimits;
    /** Oldest first: marches out now, then the last few returned ones as battle reports. */
    marches: Array<MarchView>;
    /** Attacks on the base still on their way, soonest first. */
    incoming: Array<IncomingAttackView>;
    /** One per march slot (`marchLimit`); units in `defends` slots guard the base at home. */
    formations: Array<Formation>;
    /** How many marches may be out at once. */
    marchLimit: number;
    /** Most units in total one march may carry; null means no cap. */
    marchSize: number | null;
    /** Allied troops travelling to or stationed at the base, one entry per ally. */
    garrison: Array<ReinforcementView>;
    /** The base's troops sent to allies, until they are home. */
    reinforcing: Array<OutboundReinforcementView>;
    /** How many prizes wait for the player to claim them; see GET /bases/:id/prizes. */
    unclaimedPrizes: number;
    /**
     * By kind, the ids of what the base holds that the pack has retired, such as
     * `{ buildings: ["relic"] }`: they keep working, but nothing new of them starts. Left out when
     * the base holds nothing retired.
     */
    retired?: RetiredHoldings;
};

/** The base after an item was used, and for a drop item what its rolls gave. */
export type ItemUseView = BaseView & { opened?: DropOpening };

/** The base as its player sees it, with the number of prizes it can claim now. */
export function toBaseView(pack: ContentPack, base: Base, unclaimedPrizes: number): BaseView {
    const asOf = base.resourcesAt;
    const { ratePerSecond, caps } = economy(pack, base.buildings, base.resources, base.debt);
    const grants = grantsAt(pack, base, asOf);
    const retired = retiredHoldings(pack, base);

    return {
        id: base.id,
        homeWorldId: base.homeWorldId,
        mapWorldId: base.mapWorldId,
        asOf: asOf.toISOString(),
        position: base.position,
        size: pack.map.baseSize,
        role: base.role,
        debt: base.debt,
        resources: mapValues(base.resources, (amount, resourceId) => ({
            amount: Math.floor(amount),
            cap: caps[resourceId] === Infinity ? null : (caps[resourceId] ?? 0),
            // Net of consumption for the buildings running now.
            perHour:
                Math.round((ratePerSecond[resourceId] ?? 0) * SECONDS_PER_HOUR * RATE_PRECISION) /
                RATE_PRECISION,
        })),
        buildings: Object.fromEntries([
            ...Object.entries(base.buildings),
            ...pack.buildings.map((building) => [
                building.id,
                slotLevels(building, base.buildings),
            ]),
        ]),
        slotsUnlocked: slotsUnlocked(pack, base),
        buildQueue: base.buildQueue.map((job) => ({
            id: job.id,
            buildingId: job.buildingId,
            slot: job.slot,
            targetLevel: job.targetLevel,
            ...toTimesView(job),
        })),
        units: base.units,
        wounded: base.wounded,
        hospitalCapacity: hospitalFor(pack, base).capacity,
        healQueue: base.healQueue.map((job) => ({
            id: job.id,
            unitId: job.unitId,
            count: job.count,
            ...toTimesView(job),
        })),
        trainingQueue: base.trainingQueue.map((job) => ({
            id: job.id,
            unitId: job.unitId,
            count: job.count,
            ...toTimesView(job),
        })),
        research: base.research,
        researchQueue: base.researchQueue.map((job) => ({
            id: job.id,
            researchId: job.researchId,
            targetLevel: job.targetLevel,
            ...toTimesView(job),
        })),
        items: base.items,
        perks: activePerks(base, asOf).map((perk) => ({
            itemId: perk.itemId,
            ...toTimesView(perk),
        })),
        commanders: ownedCommanders(pack, base).map(({ commander, owned }) => ({
            id: commander.id,
            unlockedAt: owned.unlockedAt.toISOString(),
            ...commanderLevel(commander, owned),
            xp: owned.xp,
            stars: owned.stars,
        })),
        beginnerProtection: toBeginnerProtectionView(beginnerProtectionAt(pack, base, asOf)),
        queueLimits: {
            build: grants.buildQueues,
            training: grants.trainingQueues,
            research: grants.researchQueues,
        },
        marches: base.marches.map((march) => toMarchView(march, asOf)),
        incoming: base.incoming
            .filter((attack) => !attack.result)
            .toSorted((left, right) => left.arrivesAt.getTime() - right.arrivesAt.getTime())
            .flatMap(toIncomingAttackViews),
        formations: formationsAt(pack, base, asOf),
        marchLimit: grants.marches,
        marchSize: grants.marchSize,
        garrison: toGarrisonView(base, asOf),
        reinforcing: toReinforcingView(base, asOf),
        unclaimedPrizes,
        ...(Object.keys(retired).length > 0 && { retired }),
    };
}

function toBeginnerProtectionView(
    protection: BeginnerProtection | null
): BeginnerProtectionView | null {
    return (
        protection && {
            active: protection.active,
            endsAt: protection.endsAt.toISOString(),
            untilBuilding: protection.untilBuilding,
            forfeitedAt: protection.forfeitedAt?.toISOString() ?? null,
        }
    );
}

function toMarchView(march: March, asOf: Date): MarchView {
    return {
        id: march.id,
        spawnId: march.spawnId,
        encounterId: march.encounterId,
        level: march.level,
        targetBaseId: march.targetBaseId,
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
            attackerBaseId: attack.attackerBaseId,
            arrivesAt: attack.arrivesAt.toISOString(),
        },
    ];
}
