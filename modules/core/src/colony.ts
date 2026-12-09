import { mapValues } from "es-toolkit";

import { sameColony, type Allied } from "./alliance.js";
import { CombatErrors, resolveCombat, type Army, type CombatModifier } from "./combat.js";
import type { ContentPack, GrantSource, Grants, RoleEffect } from "./content.js";
import { CommonErrors, defineErrors } from "./errors.js";
import {
    carryCapacity,
    GatherErrors,
    replayNode,
    type NodeArrival,
    type NodeDefence,
} from "./gather.js";
import {
    colonyCentre,
    type MarchResult,
    placeColony,
    replaySpawn,
    travelSeconds,
    levelOf,
    type SpawnArrival,
    type Tile,
} from "./map.js";

export const ColonyErrors = defineErrors({
    COLONY_LIMIT_REACHED: "conflict",
    UNKNOWN_BUILDING: "invalid",
    MAX_LEVEL_REACHED: "conflict",
    QUEUE_BUSY: "conflict",
    INSUFFICIENT_RESOURCES: "conflict",
    PREREQUISITE_NOT_MET: "conflict",
});

export const MarchErrors = defineErrors({
    UNKNOWN_SPAWN: "invalid",
    MARCH_LIMIT_REACHED: "conflict",
    MARCH_SIZE_EXCEEDED: "conflict",
    INSUFFICIENT_UNITS: "conflict",
    MARCH_NOT_RECALLABLE: "conflict",
    UNKNOWN_COLONY: "invalid",
    TARGET_SHIELDED: "conflict",
    ALLIED_TARGET: "conflict",
});

export const TrainingErrors = defineErrors({
    UNKNOWN_UNIT: "invalid",
    INVALID_COUNT: "invalid",
    TRAINING_BUSY: "conflict",
    TRAINING_BUILDING_NOT_BUILT: "conflict",
    TRAINING_CAPACITY_EXCEEDED: "conflict",
});

export const HealErrors = defineErrors({
    HEAL_BUSY: "conflict",
    INSUFFICIENT_WOUNDED: "conflict",
});

export const ResearchErrors = defineErrors({
    UNKNOWN_RESEARCH: "invalid",
    RESEARCH_BUSY: "conflict",
});

export const ItemErrors = defineErrors({
    UNKNOWN_ITEM: "invalid",
    INSUFFICIENT_ITEMS: "conflict",
    INVALID_TARGET: "invalid",
});

export const RoleErrors = defineErrors({
    UNKNOWN_ROLE: "invalid",
    ROLE_ALREADY_CHOSEN: "conflict",
});

export const GarrisonErrors = defineErrors({ UNKNOWN_FORMATION: "invalid" });

/** A building or research that is already in its queue can't be queued again until it ends. */
export const QueueErrors = defineErrors({ ALREADY_QUEUED: "conflict" });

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

export type ResearchJob = {
    researchId: string;
    targetLevel: number;
    startedAt: Date;
    endsAt: Date;
};

/**
 * Units sent to a spawn or to another colony. The fight happens at arrivesAt; survivors come home
 * at returnsAt. A recalled march never arrives: its arrivesAt becomes the moment it turned around.
 * A march has either `spawnId` (with `encounterId` and `level` copied from the spawn when it is
 * sent), `targetColonyId` or `nodeId`; `target` is the spawn's or node's tile or the colony's
 * anchor tile. A march on a node has no result while it gathers, and its returnsAt is an estimate
 * until it leaves the node (see replayNode).
 * `result` is filled in when a settle passes arrivesAt; `returned` once survivors (and the
 * reward, on a win) have been added back to the colony.
 */
export type March = {
    id: string;
    spawnId: string | null;
    encounterId: string | null;
    level: number | null;
    targetColonyId: string | null;
    nodeId: string | null;
    target: Tile;
    army: Army;
    /** The attacker's modifiers when the march was sent; its fight uses these, not later ones. */
    modifiers: CombatModifier[];
    /** A node march's snapshot for its arrival row (see NodeArrival); null for other marches. */
    gather: GatherSnapshot | null;
    startedAt: Date;
    arrivesAt: Date;
    returnsAt: Date;
    result: MarchResult | null;
    returned: boolean;
};

export type GatherSnapshot = Pick<NodeArrival, "loadPercent" | "speedPercent" | "recalledAt">;

/**
 * One entry in a colony's inbox. `type` is a generic string such as `march.fought`; `payload` is
 * JSON whose shape depends on the type. `at` is when it happened, not when it was first read.
 */
export type Report = {
    id: string;
    type: string;
    at: Date;
    payload: Record<string, unknown>;
    read: boolean;
};

/** Reports kept per colony; once past it, the oldest are dropped. */
export const KEPT_REPORTS = 50;

/**
 * Another colony's march on its way to this one, recorded on this colony (the defender) when it
 * is sent. `army`, `modifiers` and `loadPercent` are the attacker's, snapshotted then, so landing
 * it never needs the attacker's state. `result` is null until a settle passes arrivesAt; the
 * attacker's march gets the same result.
 */
export type IncomingAttack = {
    marchId: string;
    attackerColonyId: string;
    arrivesAt: Date;
    army: Army;
    modifiers: CombatModifier[];
    loadPercent: number;
    result: MarchResult | null;
};

/** A perk item in use: its effect counts while startedAt ≤ now < endsAt. */
export type Perk = { itemId: string; startedAt: Date; endsAt: Date };

/**
 * One march slot's saved line-up. A slot with `defends` ticked puts its units, as far as they are
 * at home, in the garrison that fights an attack on the colony.
 */
export type Formation = { army: Army; defends: boolean };

/** Persisted colony snapshot. Resources are exact as of resourcesAt; everything later is derived. */
export type Colony = {
    id: string;
    accountId: string;
    /** The colony's anchor (top-left) tile, fixed when it is founded. See placeColony. */
    position: Tile;
    /** The role (account class) the colony picked, or null until it picks one. */
    role: string | null;
    resources: Amounts;
    resourcesAt: Date;
    buildings: Record<string, number>;
    /** Running jobs, at most the `buildQueues` grant (more only if a grant was lost since). */
    buildQueue: BuildJob[];
    units: Record<string, number>;
    /** Units wounded in combat, in the colony's hospital (see hospitalFor). */
    wounded: Record<string, number>;
    /** At most one heal job; its units still take hospital room until it ends. */
    healQueue: TrainingJob[];
    trainingQueue: TrainingJob[];
    /** Finished research levels by research id. */
    research: Record<string, number>;
    researchQueue: ResearchJob[];
    /** Inventory: `{ itemId: count }`, never below 0. */
    items: Record<string, number>;
    /** Perks in use. Expired ones are ignored on read and dropped by the next settle. */
    perks: Perk[];
    /** Saved line-ups by slot; slots past the end are empty and don't defend. */
    formations: Formation[];
    /** Marches out now, plus the last few returned ones as battle reports. Oldest first. */
    marches: March[];
    /** The inbox, oldest first, at most KEPT_REPORTS. */
    reports: Report[];
    /** Attacks on this colony not yet landed when it was loaded, plus any a settle has landed. */
    incoming: IncomingAttack[];
    version: number;
};

export function foundColony(
    pack: ContentPack,
    ids: { id: string; accountId: string },
    now: Date,
    /** Tiles other colonies hold; the new colony is placed on a free one (see placeColony). */
    occupied: Tile[] = []
): Colony {
    return {
        ...ids,
        position: placeColony(pack, ids.id, occupied),
        role: null,
        resources: Object.fromEntries(pack.resources.map((r) => [r.id, r.starting])),
        resourcesAt: now,
        buildings: Object.fromEntries(pack.buildings.map((b) => [b.id, b.startingLevel])),
        buildQueue: [],
        units: {},
        wounded: {},
        healQueue: [],
        trainingQueue: [],
        research: {},
        researchQueue: [],
        items: {},
        perks: [],
        formations: [],
        marches: [],
        reports: [],
        incoming: [],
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

/** Amounts an attacker can't take, from the current building levels. */
export function protectedFor(pack: ContentPack, buildings: Record<string, number>): Amounts {
    const out: Amounts = {};
    for (const def of levelDefs(pack, buildings)) {
        for (const [rid, n] of Object.entries(def.protected)) {
            out[rid] = (out[rid] ?? 0) + n;
        }
    }
    return out;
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

const encounterLevel = (pack: ContentPack, m: March) => {
    if (m.spawnId === null) {
        return undefined;
    }
    const spawn = pack.map.spawns.find((s) => s.id === m.spawnId);
    return spawn && levelOf(pack, spawn);
};

const replaceMarch = (c: Colony, m: March): Colony => ({
    ...c,
    marches: c.marches.map((x) => (x.id === m.id ? m : x)),
});

/** A node march's arrival row. */
export const nodeArrivalOf = (colonyId: string, m: March): NodeArrival => ({
    nodeId: m.nodeId!,
    marchId: m.id,
    colonyId,
    arrivesAt: m.arrivesAt,
    army: m.army,
    modifiers: m.modifiers,
    ...m.gather!,
});

/** Whether a march is on its node now: arrived, not yet left, not recalled before arriving. */
const gathering = (m: March, now: Date) => m.nodeId !== null && !m.result && m.arrivesAt <= now;

/** A spawn march's arrival row. */
export const arrivalOf = (m: March): SpawnArrival => ({
    spawnId: m.spawnId!,
    marchId: m.id,
    arrivesAt: m.arrivesAt,
    army: m.army,
    modifiers: m.modifiers,
});

/**
 * The outcome on arrival, from replaying every arrival at the spawn (see replaySpawn). Pure, so
 * resolving it once and storing it equals resolving it on read.
 */
function marchArrives(pack: ContentPack, c: Colony, id: string, all: SpawnArrival[]): Colony {
    const m = c.marches.find((x) => x.id === id)!;
    const result = replaySpawn(pack, m.spawnId!, all, m.arrivesAt).results.get(m.id)!;
    return replaceMarch(c, { ...m, result });
}

/** Adds `amounts` up to the storage caps; returns the new amounts and what was actually added. */
export function addCapped(
    pack: ContentPack,
    c: Pick<Colony, "buildings" | "resources">,
    amounts: Amounts
): { resources: Amounts; added: Amounts } {
    const caps = capsFor(pack, c.buildings);
    const resources = { ...c.resources };
    const added: Amounts = {};
    for (const [rid, amount] of Object.entries(amounts)) {
        const room = Math.max(0, (caps[rid] ?? Infinity) - (resources[rid] ?? 0));
        added[rid] = Math.min(amount, room);
        resources[rid] = (resources[rid] ?? 0) + added[rid];
    }
    return { resources, added };
}

/** Adds `times` × `counts` to an inventory. */
export function addItems(items: Record<string, number>, counts: Record<string, number>, times = 1) {
    const next = { ...items };
    for (const [iid, n] of Object.entries(counts)) {
        next[iid] = (next[iid] ?? 0) + n * times;
    }
    return next;
}

/**
 * Survivors rejoin the colony and some losses may be wounded (see admitWounded); a win adds the encounter level's reward, up to the storage caps,
 * and its items. Files a `march.<outcome>` report dated returnsAt, with the reward actually added
 * (items under `reward.items`, only when some were won). Its id is the march id, so settling the
 * same return twice gives the same report.
 */
function marchReturns(pack: ContentPack, c: Colony, id: string): Colony {
    const m = c.marches.find((x) => x.id === id)!;
    const result = m.result;
    if (!result) {
        // settleWith resolves every attack a return needs; a plain settle must be given them.
        throw new Error(`march ${m.id} returns without a result`);
    }
    const units = { ...c.units };
    const losses =
        result.outcome === "fought"
            ? result.attackerLosses
            : result.outcome === "gathered"
              ? result.losses
              : {};
    for (const [uid, count] of Object.entries(m.army)) {
        const lost = losses[uid] ?? 0;
        const survivors = count - lost;
        if (survivors > 0) {
            units[uid] = (units[uid] ?? 0) + survivors;
        }
    }
    const { colony: home, admitted } = admitWounded(pack, c, losses);
    const won = result.outcome === "fought" && result.winner === "attacker";
    const level = won ? encounterLevel(pack, m) : undefined;
    const loot = won && result.outcome === "fought" ? (result.loot ?? {}) : {};
    const gathered = result.outcome === "gathered" ? result.gathered : {};
    const { resources, added } = addCapped(pack, c, level?.reward ?? { ...loot, ...gathered });
    const wonItems = level?.items ?? {};
    const items = addItems(c.items, wonItems);
    const reward = Object.keys(wonItems).length > 0 ? { ...added, items: wonItems } : added;
    const report: Report = {
        id: m.id,
        type: `march.${result.outcome}`,
        at: m.returnsAt,
        payload: {
            marchId: m.id,
            spawnId: m.spawnId,
            encounterId: m.encounterId,
            level: m.level,
            targetColonyId: m.targetColonyId,
            nodeId: m.nodeId,
            result,
            reward,
            ...woundedField(admitted),
        },
        read: false,
    };
    const reports = [...c.reports.filter((r) => r.id !== report.id), report].slice(-KEPT_REPORTS);
    return replaceMarch({ ...home, units, resources, items, reports }, { ...m, returned: true });
}

/** The colony's hospital from its current building levels: summed capacity and wounded percent. */
export function hospitalFor(pack: ContentPack, buildings: Record<string, number>) {
    let capacity = 0;
    let woundedPercent = 0;
    for (const def of levelDefs(pack, buildings)) {
        capacity += def.hospital?.capacity ?? 0;
        woundedPercent += def.hospital?.woundedPercent ?? 0;
    }
    return { capacity, woundedPercent: Math.min(100, woundedPercent) };
}

/** Units taking hospital room: the wounded plus those being healed. */
export function hospitalUsed(c: Pick<Colony, "wounded" | "healQueue">): number {
    const wounded = Object.values(c.wounded).reduce((x, y) => x + y, 0);
    return wounded + c.healQueue.reduce((x, j) => x + j.count, 0);
}

/**
 * Some of the colony's combat `losses` become wounded instead of dying: `woundedPercent` % of
 * each unit's losses, rounded down, while the hospital has room, unit ids in sorted order. The
 * rest die. Returns the colony and the units it admitted.
 */
function admitWounded(
    pack: ContentPack,
    c: Colony,
    losses: Army
): { colony: Colony; admitted: Army } {
    const { capacity, woundedPercent } = hospitalFor(pack, c.buildings);
    let room = Math.max(0, capacity - hospitalUsed(c));
    const wounded = { ...c.wounded };
    const admitted: Army = {};
    for (const uid of Object.keys(losses).toSorted()) {
        const n = Math.min(room, Math.floor((losses[uid] * woundedPercent) / 100));
        if (n > 0) {
            wounded[uid] = (wounded[uid] ?? 0) + n;
            admitted[uid] = n;
            room -= n;
        }
    }
    return { colony: { ...c, wounded }, admitted };
}

/** A report's `wounded` field, left out when none were wounded so reports without it stay as they were. */
const woundedField = (wounded: Army) => (Object.keys(wounded).length > 0 ? { wounded } : {});

/** The modifiers the colony's units fight with at `now`: research, role and active perks. */
export function colonyModifiers(pack: ContentPack, c: Colony, now: Date): CombatModifier[] {
    return [
        ...researchModifiers(pack, c.research),
        ...roleModifiers(pack, c),
        ...perkEffects(pack, c, now).flatMap((e) => e.modifiers),
    ];
}

/**
 * Another colony's march lands, at its arrivesAt. It fights the garrison at that moment, with the
 * defender's modifiers at that moment and the attacker's snapshotted ones. Some garrison losses
 * may be wounded (see admitWounded); the rest are permanent. If the attacker wins, its survivors
 * take resources above the protected amounts, up to their carrying capacity, the same share of
 * each. Files a `colony.attacked` report dated arrivesAt. An attack that lands under a shield, or
 * from a colony `allied` with the defender at that moment, finds `no-target` instead.
 */
function attackLands(pack: ContentPack, c: Colony, marchId: string, allied: Allied): Colony {
    const a = c.incoming.find((x) => x.marchId === marchId)!;
    if (
        allied(a.attackerColonyId, c.id, a.arrivesAt) ||
        grantsAt(pack, c, a.arrivesAt).shield > 0
    ) {
        return landed(c, a, { outcome: "no-target" }, {});
    }
    const fight = resolveCombat(pack, a.army, garrison(pack, c, a.arrivesAt), {
        attacker: a.modifiers,
        defender: colonyModifiers(pack, c, a.arrivesAt),
    });
    const units = { ...c.units };
    for (const [uid, n] of Object.entries(fight.defenderLosses)) {
        units[uid] -= n;
    }
    const loot: Amounts = {};
    const resources = { ...c.resources };
    if (fight.winner === "attacker") {
        const survivors = mapValues(a.army, (n, uid) => n - (fight.attackerLosses[uid] ?? 0));
        const capacity = carryCapacity(pack, survivors, a.loadPercent);
        const safe = protectedFor(pack, c.buildings);
        const lootable = mapValues(resources, (n, rid) => Math.max(0, n - (safe[rid] ?? 0)));
        const total = Object.values(lootable).reduce((x, y) => x + y, 0);
        const share = total > 0 ? Math.min(1, capacity / total) : 0;
        for (const [rid, n] of Object.entries(lootable)) {
            const taken = Math.floor(n * share);
            if (taken > 0) {
                loot[rid] = taken;
                resources[rid] -= taken;
            }
        }
    }
    const { colony: hurt, admitted } = admitWounded(pack, c, fight.defenderLosses);
    const result: MarchResult = { outcome: "fought", ...fight, loot };
    return landed({ ...hurt, units, resources }, a, result, loot, admitted);
}

/** Records a landed attack's result and files the defender's `colony.attacked` report. */
function landed(
    c: Colony,
    a: IncomingAttack,
    result: MarchResult,
    lost: Amounts,
    wounded: Army = {}
): Colony {
    const report: Report = {
        id: a.marchId,
        type: "colony.attacked",
        at: a.arrivesAt,
        payload: {
            marchId: a.marchId,
            attackerColonyId: a.attackerColonyId,
            result,
            lost,
            ...woundedField(wounded),
        },
        read: false,
    };
    return {
        ...c,
        reports: [...c.reports.filter((r) => r.id !== report.id), report].slice(-KEPT_REPORTS),
        incoming: c.incoming.map((x) => (x === a ? { ...a, result } : x)),
    };
}

/**
 * Files the holder's `march.attacked` report for a fight it defended on a node, dated the fight.
 * Its id is the attacker's march id. A gathering march is replayed on every settle, so a report
 * already filed is kept as it is (with its read flag).
 */
function marchAttacked(c: Colony, m: March, d: NodeDefence): Colony {
    if (c.reports.some((r) => r.id === d.attackerMarchId)) {
        return c;
    }
    const report: Report = {
        id: d.attackerMarchId,
        type: "march.attacked",
        at: d.at,
        payload: {
            marchId: m.id,
            attackerColonyId: d.attackerColonyId,
            nodeId: m.nodeId,
            result: d.result,
            lost: d.lost,
        },
        read: false,
    };
    return { ...c, reports: [...c.reports, report].slice(-KEPT_REPORTS) };
}

/**
 * A node march that has arrived: replays its node to `now` (see replayNode). If it has left, its
 * result is final and its return is due one leg later; if it is still there, its returnsAt is
 * updated to the current estimate.
 */
function nodeCompletions(
    pack: ContentPack,
    c: Colony,
    m: March,
    now: Date,
    others: NodeArrival[],
    allied: Allied
): Completion[] {
    // Own rows first, so a recall not yet saved anywhere else wins the de-duplication. Only
    // marches without a result: older ones come from the rows alone (see nodePruneBefore).
    const own = c.marches
        .filter((x) => x.nodeId !== null && !x.result)
        .map((x) => nodeArrivalOf(c.id, x));
    const state = replayNode(pack, m.nodeId!, [...own, ...others], now, allied);
    const leg = m.arrivesAt.getTime() - m.startedAt.getTime();
    const attacked: Completion[] = state.defences
        .filter((d) => d.marchId === m.id)
        .map((d) => ({ at: d.at, apply: (x) => marchAttacked(x, m, d) }));
    const visit = state.visits.get(m.id);
    if (!visit) {
        const departsAt = state.occupant?.marchId === m.id ? state.occupant.departsAt : now;
        const returnsAt = new Date(departsAt.getTime() + leg);
        return [
            ...attacked,
            { at: m.arrivesAt, apply: (x) => replaceMarch(x, { ...m, returnsAt }) },
        ];
    }
    const left = {
        ...m,
        result: visit.result,
        returnsAt: new Date(visit.departsAt.getTime() + leg),
    };
    const due: Completion[] = [
        ...attacked,
        { at: visit.departsAt, apply: (x) => replaceMarch(x, left) },
    ];
    if (left.returnsAt <= now) {
        due.push({ at: left.returnsAt, apply: (x) => marchReturns(pack, x, m.id) });
    }
    return due;
}

function dueCompletions(
    pack: ContentPack,
    c: Colony,
    now: Date,
    arrivals: SpawnArrival[],
    attacks: ReadonlyMap<string, MarchResult>,
    nodeArrivals: NodeArrival[] | undefined,
    allied: Allied
): Completion[] {
    const due: Completion[] = [];
    // The colony's own marches without a result as of the last save, then everyone's rows. A
    // recalled march never arrives, and older own marches come from the rows alone, so a replay
    // of rows with an unneeded prefix pruned (see spawnPruneBefore) can't bring one back.
    const spawnRows = [
        ...c.marches.filter((x) => x.spawnId !== null && !x.result).map(arrivalOf),
        ...arrivals,
    ];
    for (const build of c.buildQueue.filter((j) => j.endsAt <= now)) {
        due.push({
            at: build.endsAt,
            apply: (x) => ({
                ...x,
                buildings: { ...x.buildings, [build.buildingId]: build.targetLevel },
                buildQueue: x.buildQueue.filter((j) => j !== build),
            }),
        });
    }
    for (const training of c.trainingQueue.filter((j) => j.endsAt <= now)) {
        due.push({
            at: training.endsAt,
            apply: (x) => ({
                ...x,
                units: {
                    ...x.units,
                    [training.unitId]: (x.units[training.unitId] ?? 0) + training.count,
                },
                trainingQueue: x.trainingQueue.filter((j) => j !== training),
            }),
        });
    }
    for (const heal of c.healQueue.filter((j) => j.endsAt <= now)) {
        due.push({
            at: heal.endsAt,
            apply: (x) => ({
                ...x,
                units: { ...x.units, [heal.unitId]: (x.units[heal.unitId] ?? 0) + heal.count },
                healQueue: x.healQueue.filter((j) => j !== heal),
            }),
        });
    }
    // Finished research files no report: it shows on the colony instead.
    for (const job of c.researchQueue.filter((j) => j.endsAt <= now)) {
        due.push({
            at: job.endsAt,
            apply: (x) => ({
                ...x,
                research: { ...x.research, [job.researchId]: job.targetLevel },
                researchQueue: x.researchQueue.filter((j) => j !== job),
            }),
        });
    }
    for (const m of c.marches) {
        if (m.nodeId !== null && !m.result && m.arrivesAt <= now) {
            if (nodeArrivals) {
                due.push(...nodeCompletions(pack, c, m, now, nodeArrivals, allied));
            }
            continue;
        }
        if (!m.result && m.arrivesAt <= now) {
            if (m.spawnId !== null) {
                due.push({ at: m.arrivesAt, apply: (x) => marchArrives(pack, x, m.id, spawnRows) });
            } else if (attacks.has(m.id)) {
                const result = attacks.get(m.id)!;
                due.push({ at: m.arrivesAt, apply: (x) => replaceMarch(x, { ...m, result }) });
            }
        }
        if (!m.returned && m.returnsAt <= now) {
            due.push({ at: m.returnsAt, apply: (x) => marchReturns(pack, x, m.id) });
        }
    }
    // Attacks land after the colony's own changes due at the same moment, in arrival order
    // (ties by march id), so every reader lands them in the same order. The sort is stable.
    const landing = c.incoming
        .filter((a) => !a.result && a.arrivesAt <= now)
        .toSorted(
            (a, b) =>
                a.arrivesAt.getTime() - b.arrivesAt.getTime() || (a.marchId < b.marchId ? -1 : 1)
        );
    for (const a of landing) {
        due.push({ at: a.arrivesAt, apply: (x) => attackLands(pack, x, a.marchId, allied) });
    }
    return due.toSorted((a, b) => a.at.getTime() - b.at.getTime());
}

/**
 * Lazily brings a colony to `now`: finished jobs are applied in time order, and production runs
 * at the rates in force between them, so a finished build changes rates from its endsAt onward.
 *
 * `arrivals` are other colonies' arrivals at the spawns this colony's marches target, up to
 * `now`. A march's outcome depends on who reached its spawn first, so leaving one out can change
 * results; the colony's own marches are always included.
 *
 * `attacks` holds the results of this colony's marches on other colonies, by march id: they
 * depend on the target's state, so the caller works them out (see settleWith). A march on a
 * colony without one stays unresolved; one whose return is due must have one.
 *
 * `nodeArrivals` are every arrival, up to `now`, at the nodes this colony's marches gather from.
 * Without them, marches that have reached a node are left as they are, so re-settling a colony
 * that was settled with them never undoes their progress.
 */
export function settle(
    pack: ContentPack,
    colony: Colony,
    now: Date,
    arrivals: SpawnArrival[] = [],
    attacks: ReadonlyMap<string, MarchResult> = new Map(),
    nodeArrivals?: NodeArrival[],
    /** Who is on the same side, at nodes and for attacks landing; see alliedBy. */
    allied: Allied = sameColony
): Colony {
    let c = colony;
    for (const job of dueCompletions(pack, colony, now, arrivals, attacks, nodeArrivals, allied)) {
        c = job.apply(job.at > c.resourcesAt ? advance(pack, c, job.at) : c);
    }
    c = now > c.resourcesAt ? advance(pack, c, now) : c;
    // Nothing in a settle reads perks, so expired ones can go; every save settles first.
    return c.perks.some((p) => p.endsAt <= now) ? { ...c, perks: activePerks(c, now) } : c;
}

type Requirement = { buildingId: string; level: number } | { researchId: string; level: number };

/** Throws PREREQUISITE_NOT_MET unless every settled building or research level is reached. */
function requireLevels(c: Pick<Colony, "buildings" | "research">, requires: Requirement[]) {
    for (const req of requires) {
        const [kind, rid, have] =
            "buildingId" in req
                ? ["building", req.buildingId, c.buildings[req.buildingId]]
                : ["research", req.researchId, c.research[req.researchId]];
        if ((have ?? 0) < req.level) {
            throw ColonyErrors.PREREQUISITE_NOT_MET(`requires ${kind} ${rid} level ${req.level}`);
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

/** Returns items minus `times` × cost, or throws INSUFFICIENT_ITEMS. Counts never go below 0. */
export function deductItems(
    items: Record<string, number>,
    cost: Record<string, number>,
    times = 1
): Record<string, number> {
    const next = { ...items };
    for (const [iid, n] of Object.entries(cost)) {
        if ((next[iid] ?? 0) < n * times) {
            throw ItemErrors.INSUFFICIENT_ITEMS(`not enough ${iid}`);
        }
        next[iid] -= n * times;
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
    if (c.buildQueue.length >= grantsAt(pack, c, now).buildQueues) {
        throw ColonyErrors.QUEUE_BUSY();
    }
    if (c.buildQueue.some((j) => j.buildingId === buildingId)) {
        throw QueueErrors.ALREADY_QUEUED(`${buildingId} is already being built`);
    }
    const targetLevel = (c.buildings[buildingId] ?? 0) + 1;
    const level = def.levels[targetLevel - 1];
    if (!level) {
        throw ColonyErrors.MAX_LEVEL_REACHED();
    }
    requireLevels(c, level.requires);
    return {
        ...c,
        resources: deduct(c.resources, level.cost),
        items: deductItems(c.items, level.itemCost),
        buildQueue: [
            ...c.buildQueue,
            {
                buildingId,
                targetLevel,
                startedAt: now,
                endsAt: new Date(now.getTime() + level.buildSeconds * 1000),
            },
        ],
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
    // Each training building runs its own queue: up to `trainingQueues` jobs at once.
    const busy = c.trainingQueue.filter(
        (j) => pack.units.find((u) => u.id === j.unitId)?.trainedIn === def.trainedIn
    ).length;
    if (busy >= grantsAt(pack, c, now).trainingQueues) {
        throw TrainingErrors.TRAINING_BUSY(`${def.trainedIn} is already training`);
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
    requireLevels(c, def.requires);
    return {
        ...c,
        resources: deduct(c.resources, def.trainCost, count),
        items: deductItems(c.items, def.itemCost, count),
        trainingQueue: [
            ...c.trainingQueue,
            {
                unitId,
                count,
                startedAt: now,
                endsAt: new Date(now.getTime() + count * def.trainSeconds * 1000),
            },
        ],
    };
}

/**
 * Starts healing `count` wounded units of one kind on a settled colony. It costs the pack's
 * `heal.costPercent` of their trainCost, rounded up, and takes `heal.timePercent` of their
 * trainSeconds, rounded up; one heal job runs at a time. They rejoin the colony when it ends.
 */
export function startHeal(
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
    if (c.healQueue.length > 0) {
        throw HealErrors.HEAL_BUSY();
    }
    if ((c.wounded[unitId] ?? 0) < count) {
        throw HealErrors.INSUFFICIENT_WOUNDED(`only ${c.wounded[unitId] ?? 0} ${unitId} wounded`);
    }
    const { costPercent, timePercent } = pack.colony.heal;
    const cost = mapValues(def.trainCost, (n) => Math.ceil((n * count * costPercent) / 100));
    const seconds = Math.ceil((def.trainSeconds * count * timePercent) / 100);
    const left = c.wounded[unitId] - count;
    const wounded = { ...c.wounded, [unitId]: left };
    if (left === 0) {
        delete wounded[unitId];
    }
    return {
        ...c,
        resources: deduct(c.resources, cost),
        wounded,
        healQueue: [
            { unitId, count, startedAt: now, endsAt: new Date(now.getTime() + seconds * 1000) },
        ],
    };
}

/** Starts the next level of a research on a settled colony: validates, deducts, queues. */
export function startResearch(
    pack: ContentPack,
    colony: Colony,
    researchId: string,
    now: Date
): Colony {
    const c = settle(pack, colony, now);
    const def = pack.research.find((r) => r.id === researchId);
    if (!def) {
        throw ResearchErrors.UNKNOWN_RESEARCH(`unknown research "${researchId}"`);
    }
    if (c.researchQueue.length >= grantsAt(pack, c, now).researchQueues) {
        throw ResearchErrors.RESEARCH_BUSY();
    }
    if (c.researchQueue.some((j) => j.researchId === researchId)) {
        throw QueueErrors.ALREADY_QUEUED(`${researchId} is already being researched`);
    }
    const targetLevel = (c.research[researchId] ?? 0) + 1;
    const level = def.levels[targetLevel - 1];
    if (!level) {
        throw ColonyErrors.MAX_LEVEL_REACHED();
    }
    requireLevels(c, level.requires);
    return {
        ...c,
        resources: deduct(c.resources, level.cost),
        items: deductItems(c.items, level.itemCost),
        researchQueue: [
            ...c.researchQueue,
            {
                researchId,
                targetLevel,
                startedAt: now,
                endsAt: new Date(now.getTime() + level.researchSeconds * 1000),
            },
        ],
    };
}

export type MarchPhase = "outbound" | "gathering" | "returning" | "done";

export function marchPhase(m: March, now: Date): MarchPhase {
    if (now < m.arrivesAt) {
        return "outbound";
    }
    if (gathering(m, now)) {
        return "gathering";
    }
    return now < m.returnsAt ? "returning" : "done";
}

/** Current levels of finished research, like levelDefs for buildings. */
function researchDefs(pack: ContentPack, research: Record<string, number>) {
    return pack.research.flatMap((r) => {
        const level = research[r.id] ?? 0;
        return level === 0 ? [] : [r.levels[level - 1]];
    });
}

/** Sums grant sources. `marchSize` stays null (no cap) unless some source sets it. */
export function sumGrants(sources: GrantSource[]): Grants {
    const total: Grants = {
        marches: 0,
        marchSize: null,
        buildQueues: 0,
        trainingQueues: 0,
        researchQueues: 0,
        shield: 0,
    };
    for (const g of sources) {
        total.marches += g.marches ?? 0;
        total.buildQueues += g.buildQueues ?? 0;
        total.trainingQueues += g.trainingQueues ?? 0;
        total.researchQueues += g.researchQueues ?? 0;
        total.shield += g.shield ?? 0;
        if (g.marchSize !== undefined) {
            total.marchSize = (total.marchSize ?? 0) + g.marchSize;
        }
    }
    return total;
}

/**
 * What the colony's settings, current building levels and finished research grant, summed. Like
 * `storage`, a building or research counts only its current level's grants. `extra` takes any
 * other source (a perk, an item) that the caller has found active; the engine just adds it.
 */
export function grantsFor(
    pack: ContentPack,
    c: Pick<Colony, "buildings" | "research"> & { role?: string | null },
    extra: GrantSource[] = []
): Grants {
    return sumGrants([
        pack.colony.grants,
        roleOf(pack, c)?.grants ?? {},
        ...levelDefs(pack, c.buildings).map((d) => d.grants),
        ...researchDefs(pack, c.research).map((d) => d.grants),
        ...extra,
    ]);
}

const roleOf = (pack: ContentPack, c: { role?: string | null }) =>
    pack.roles.find((r) => r.id === c.role);

/** The modifiers of the colony's role, for both attacking and defending (filtered by `when`). */
export const roleModifiers = (pack: ContentPack, c: { role?: string | null }) =>
    roleOf(pack, c)?.modifiers ?? [];

/** The summed percent of the colony's role effects of one type. */
const roleEffectPercent = (
    pack: ContentPack,
    c: { role?: string | null },
    type: RoleEffect["type"]
) =>
    (roleOf(pack, c)?.effects ?? [])
        .filter((e) => e.type === type)
        .reduce((sum, e) => sum + e.percent, 0);

/** The summed `load` effect percent of the colony's role. */
export const roleLoadPercent = (pack: ContentPack, c: { role?: string | null }) =>
    roleEffectPercent(pack, c, "load");

/**
 * Picks the colony's role. A role is chosen once: switching is not supported yet
 * (ROLE_ALREADY_CHOSEN). Throws UNKNOWN_ROLE for an id the pack doesn't have.
 */
export function chooseRole(pack: ContentPack, colony: Colony, roleId: string, now: Date): Colony {
    const c = settle(pack, colony, now);
    if (!pack.roles.some((r) => r.id === roleId)) {
        throw RoleErrors.UNKNOWN_ROLE(`unknown role "${roleId}"`);
    }
    if (c.role !== null) {
        throw RoleErrors.ROLE_ALREADY_CHOSEN();
    }
    return { ...c, role: roleId };
}

export const activePerks = (c: Pick<Colony, "perks">, now: Date) =>
    c.perks.filter((p) => p.startedAt <= now && now < p.endsAt);

/** The perk effects active at `now`. */
function perkEffects(pack: ContentPack, c: Pick<Colony, "perks">, now: Date) {
    return activePerks(c, now).flatMap((p) => {
        const e = pack.items.find((i) => i.id === p.itemId)?.effect;
        return e?.type === "perk" ? [e] : [];
    });
}

/** Grants of the perks active at `now`, for grantsFor's `extra`. */
export const perkGrants = (pack: ContentPack, c: Pick<Colony, "perks">, now: Date) =>
    perkEffects(pack, c, now).map((e) => e.grants);

/** Grants from every source, with the perks active at `now`. */
const grantsAt = (pack: ContentPack, c: Colony, now: Date) =>
    grantsFor(pack, c, perkGrants(pack, c, now));

/** The attacker modifiers of the colony's finished research, current levels only. */
export function researchModifiers(
    pack: ContentPack,
    research: Record<string, number>
): CombatModifier[] {
    return researchDefs(pack, research).flatMap((d) => d.modifiers);
}

/** Throws unless every unit exists, can fight and has a positive integer count. */
function checkArmy(pack: ContentPack, army: Army) {
    for (const [uid, count] of Object.entries(army)) {
        const def = pack.units.find((u) => u.id === uid);
        if (!def) {
            throw TrainingErrors.UNKNOWN_UNIT(`unknown unit "${uid}"`);
        }
        if (!Number.isInteger(count) || count < 1) {
            throw CombatErrors.INVALID_COUNT(`invalid count for "${uid}"`);
        }
        if (!def.stats) {
            throw CombatErrors.UNIT_CANNOT_FIGHT(`unit "${uid}" has no combat stats`);
        }
    }
}

/** The colony's formations, one per march slot (the `marches` grant at `now`), empty if unset. */
export function formationsAt(pack: ContentPack, c: Colony, now: Date): Formation[] {
    return Array.from(
        { length: grantsAt(pack, c, now).marches },
        (_, i) => c.formations[i] ?? { army: {}, defends: false }
    );
}

/**
 * Saves the line-up of march slot `slot` (0-based, below the `marches` grant, UNKNOWN_FORMATION
 * otherwise). The army may be empty, and may name more units than the colony has: only units at
 * home when an attack lands defend.
 */
export function setFormation(
    pack: ContentPack,
    colony: Colony,
    slot: number,
    formation: Formation,
    now: Date
): Colony {
    const c = settle(pack, colony, now);
    const slots = formationsAt(pack, c, now);
    if (!Number.isInteger(slot) || slot < 0 || slot >= slots.length) {
        throw GarrisonErrors.UNKNOWN_FORMATION(`slots are 0-${slots.length - 1}`);
    }
    checkArmy(pack, formation.army);
    slots[slot] = { army: { ...formation.army }, defends: formation.defends };
    return { ...c, formations: slots };
}

/**
 * The units that defend the colony at `now`: ticked slots in order, each taking up to its
 * line-up from the units at home not already taken by an earlier slot. Units on a march, or in no
 * ticked slot, don't defend.
 */
export function garrison(pack: ContentPack, c: Colony, now: Date): Army {
    const home = { ...c.units };
    const out: Army = {};
    for (const f of formationsAt(pack, c, now).filter((x) => x.defends)) {
        for (const [uid, n] of Object.entries(f.army)) {
            const take = Math.min(n, home[uid] ?? 0);
            if (take > 0) {
                out[uid] = (out[uid] ?? 0) + take;
                home[uid] -= take;
            }
        }
    }
    return out;
}

/** Returned marches kept on the colony as battle reports; older ones are dropped. */
export const KEPT_RETURNED_MARCHES = 5;

/**
 * Sends units from a settled colony to a spawn. Travel each way is the straight-line distance
 * from the colony to the spawn × the map's `secondsPerTile` (see travelSeconds).
 * Marches out at once are limited by the `marches` grant, and units in one march by the
 * `marchSize` grant, if any source sets it. Units leave the colony now; the fight
 * is resolved on arrival.
 */
export function startMarch(
    pack: ContentPack,
    colony: Colony,
    march: { id: string; spawnId: string },
    army: Army,
    now: Date
): Colony {
    const { id, spawnId } = march;
    const spawn = pack.map.spawns.find((s) => s.id === spawnId);
    if (!spawn) {
        throw MarchErrors.UNKNOWN_SPAWN(`unknown spawn "${spawnId}"`);
    }
    return launch(
        pack,
        colony,
        {
            id,
            spawnId,
            encounterId: spawn.encounterId,
            level: spawn.level,
            targetColonyId: null,
            nodeId: null,
            gather: null,
            target: { x: spawn.x, y: spawn.y },
        },
        army,
        now
    );
}

/**
 * Sends units from a settled colony to attack another colony, settled to `now`, like startMarch.
 * Travel is measured centre to centre. The caller records `attackOf` on the target. Throws
 * UNKNOWN_COLONY for the colony itself, ALLIED_TARGET when the caller says the two are allied
 * now, and TARGET_SHIELDED while the target has a shield. Attacking ends the sender's own shield
 * perks.
 */
export function startAttack(
    pack: ContentPack,
    colony: Colony,
    march: { id: string; target: Colony; allied?: boolean },
    army: Army,
    now: Date
): Colony {
    const { id, target } = march;
    if (target.id === colony.id) {
        throw MarchErrors.UNKNOWN_COLONY("a colony can't attack itself");
    }
    if (march.allied) {
        throw MarchErrors.ALLIED_TARGET("a colony can't attack an ally");
    }
    if (grantsAt(pack, target, now).shield > 0) {
        throw MarchErrors.TARGET_SHIELDED();
    }
    const shields = (p: Perk) => {
        const e = pack.items.find((i) => i.id === p.itemId)?.effect;
        return e?.type === "perk" && (e.grants.shield ?? 0) > 0;
    };
    const unshielded = { ...colony, perks: colony.perks.filter((p) => !shields(p)) };
    return launch(
        pack,
        unshielded,
        {
            id,
            spawnId: null,
            encounterId: null,
            level: null,
            targetColonyId: target.id,
            nodeId: null,
            gather: null,
            target: target.position,
        },
        army,
        now,
        colonyCentre(pack, target.position)
    );
}

/** What the defender records when `march` (just sent by `attacker`) is on its way. */
export const attackOf = (pack: ContentPack, attacker: Colony, march: March): IncomingAttack => ({
    marchId: march.id,
    attackerColonyId: attacker.id,
    arrivesAt: march.arrivesAt,
    army: march.army,
    modifiers: march.modifiers,
    loadPercent: roleLoadPercent(pack, attacker),
    result: null,
});

/**
 * Sends units from a settled colony to gather at a resource node, like startMarch. The march
 * carries the role's `load` and `gatherSpeed` percents with it. The caller records `nodeArrivalOf` for it.
 */
export function startGather(
    pack: ContentPack,
    colony: Colony,
    march: { id: string; nodeId: string },
    army: Army,
    now: Date
): Colony {
    const node = pack.map.nodes.find((n) => n.id === march.nodeId);
    if (!node) {
        throw GatherErrors.UNKNOWN_NODE(`unknown node "${march.nodeId}"`);
    }
    return launch(
        pack,
        colony,
        {
            id: march.id,
            spawnId: null,
            encounterId: null,
            level: null,
            targetColonyId: null,
            nodeId: node.id,
            gather: {
                loadPercent: roleLoadPercent(pack, colony),
                speedPercent: roleEffectPercent(pack, colony, "gatherSpeed"),
                recalledAt: null,
            },
            target: { x: node.x, y: node.y },
        },
        army,
        now
    );
}

type MarchTarget = Pick<
    March,
    "id" | "spawnId" | "encounterId" | "level" | "targetColonyId" | "nodeId" | "gather" | "target"
>;

function launch(
    pack: ContentPack,
    colony: Colony,
    to: MarchTarget,
    army: Army,
    now: Date,
    /** Where travel is measured to, if not `to.target`: a colony's centre. */
    aim: Tile = to.target
): Colony {
    const c = settle(pack, colony, now);
    const entries = Object.entries(army);
    if (entries.length === 0) {
        throw CombatErrors.INVALID_COUNT("a march needs at least one unit");
    }
    checkArmy(pack, army);
    const out = c.marches.filter((m) => !m.returned).length;
    const grants = grantsAt(pack, c, now);
    if (out >= grants.marches) {
        throw MarchErrors.MARCH_LIMIT_REACHED(`at most ${grants.marches} marches at once`);
    }
    const size = entries.reduce((n, [, count]) => n + count, 0);
    if (grants.marchSize !== null && size > grants.marchSize) {
        throw MarchErrors.MARCH_SIZE_EXCEEDED(`at most ${grants.marchSize} units in one march`);
    }
    const units = { ...c.units };
    for (const [uid, count] of entries) {
        if ((units[uid] ?? 0) < count) {
            throw MarchErrors.INSUFFICIENT_UNITS(`not enough ${uid}`);
        }
        units[uid] -= count;
    }
    const returned = c.marches.filter((m) => m.returned);
    const dropped = new Set(
        returned.slice(0, Math.max(0, returned.length - KEPT_RETURNED_MARCHES + 1)).map((m) => m.id)
    );
    const leg = travelSeconds(pack, colonyCentre(pack, c.position), aim) * 1000;
    return {
        ...c,
        units,
        marches: [
            ...c.marches.filter((m) => !dropped.has(m.id)),
            {
                ...to,
                army: { ...army },
                modifiers: colonyModifiers(pack, c, now),
                startedAt: now,
                arrivesAt: new Date(now.getTime() + leg),
                returnsAt: new Date(now.getTime() + 2 * leg),
                result: null,
                returned: false,
            },
        ],
    };
}

export type RecallMode = "walk" | "instant";

/**
 * Brings a march home early, on a settled colony.
 *
 * - `walk`: an outbound march turns around now and takes as long to come back as it has
 *   travelled, so `returnsAt = now + (now - startedAt)`. It never arrives: its result is
 *   `recalled`, `arrivesAt` becomes `now` (the turn-around), and every unit comes home.
 * - `instant`: the march is home now, outbound or already returning. An outbound march becomes
 *   `recalled` as with `walk`; a returning one keeps its result. The hook for a future teleport.
 *
 * A march gathering at a node leaves it now with what it has gathered and walks home one leg
 * (`instant`: is home now); `nodeArrivals` must hold every arrival at its node up to now, and the
 * caller records `recalledAt` on its arrival row.
 *
 * Throws NOT_FOUND for an unknown march, and MARCH_NOT_RECALLABLE for one already home, or for
 * `walk` once the march has arrived (except while it gathers). The caller must forget the march's
 * spawn or node arrival when the result becomes `recalled`.
 */
export function recallMarch(
    pack: ContentPack,
    colony: Colony,
    marchId: string,
    now: Date,
    mode: RecallMode,
    nodeArrivals: NodeArrival[] = [],
    allied: Allied = sameColony
): Colony {
    const c = settle(pack, colony, now);
    const m = c.marches.find((x) => x.id === marchId);
    if (!m) {
        throw CommonErrors.NOT_FOUND("march not found");
    }
    if (gathering(m, now)) {
        const left = settle(
            pack,
            replaceMarch(c, { ...m, gather: { ...m.gather!, recalledAt: now } }),
            now,
            [],
            new Map(),
            nodeArrivals,
            allied
        );
        return mode === "walk" ? left : recallMarch(pack, left, marchId, now, "instant");
    }
    if (m.returned || (mode === "walk" && m.result)) {
        throw MarchErrors.MARCH_NOT_RECALLABLE();
    }
    const travelled = now.getTime() - m.startedAt.getTime();
    const recalled: March = m.result
        ? { ...m, returnsAt: now }
        : {
              ...m,
              result: { outcome: "recalled" },
              arrivesAt: now,
              returnsAt: mode === "walk" ? new Date(now.getTime() + travelled) : now,
          };
    // An instant recall is due now, so settling brings the units home at once.
    return settle(pack, replaceMarch(c, recalled), now);
}

/** Marks the given reports read, or every report with "all". Unknown ids are ignored. */
export function markReportsRead(colony: Colony, ids: string[] | "all"): Colony {
    const pick = ids === "all" ? () => true : (r: Report) => ids.includes(r.id);
    return {
        ...colony,
        reports: colony.reports.map((r) => (pick(r) ? { ...r, read: true } : r)),
    };
}
