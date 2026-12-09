import { randomUUID } from "node:crypto";

import {
    AllianceErrors,
    CommonErrors,
    createAlliance,
    joinAlliance,
    leaveAlliance,
    kickMember,
    type Alliance,
    economy,
    arrivalOf,
    foundColony,
    grantsFor,
    hospitalFor,
    marchPhase,
    replaySpawn,
    spawnPruneBefore,
    replayNode,
    nodePruneBefore,
    nodeArrivalOf,
    nodeArrivalsFor,
    alliesAt,
    startGather,
    settleWith,
    startMarch,
    startAttack,
    attackOf,
    MarchErrors,
    recallMarch,
    markReportsRead,
    startResearch,
    startTraining,
    startHeal,
    startUpgrade,
    useItem,
    chooseRole,
    formationsAt,
    setFormation,
    activePerks,
    perkGrants,
    type Army,
    type Authenticator,
    type Clock,
    type Colony,
    type ContentPack,
    type Formation,
    type MarchResult,
    type Repositories,
    type SettleSources,
    type Tile,
    type UnitOfWork,
    type UseItemOptions,
} from "@4x-engine/core";
import { mapValues } from "es-toolkit";

export type Deps = {
    pack: ContentPack;
    clock: Clock;
    uow: UnitOfWork;
    auth: Authenticator;
};

/** The colony as a client sees it, settled to `now`. */
export type ColonyView = {
    id: string;
    asOf: string;
    /** The colony's anchor (top-left) tile; it covers `size` × `size` tiles from there. */
    position: Tile;
    size: number;
    /** The role (account class) picked, or null. */
    role: string | null;
    resources: Record<string, { amount: number; cap: number; perHour: number }>;
    buildings: Record<string, number>;
    /** Running jobs, oldest first; `queueLimits.build` may run at once. */
    buildQueue: { buildingId: string; targetLevel: number; startedAt: string; endsAt: string }[];
    units: Record<string, number>;
    /** Wounded units in the hospital, and how many it holds in all (0 without one). */
    wounded: Record<string, number>;
    hospitalCapacity: number;
    /** At most one job: wounded units healing, back in `units` at endsAt. */
    healQueue: { unitId: string; count: number; startedAt: string; endsAt: string }[];
    trainingQueue: { unitId: string; count: number; startedAt: string; endsAt: string }[];
    /** Finished research levels by research id. */
    research: Record<string, number>;
    researchQueue: { researchId: string; targetLevel: number; startedAt: string; endsAt: string }[];
    /** Inventory: `{ itemId: count }`. */
    items: Record<string, number>;
    /** Perks active now. */
    perks: { itemId: string; startedAt: string; endsAt: string }[];
    /** How many jobs each queue may run at once, from grants; `training` is per training building. */
    queueLimits: { build: number; training: number; research: number };
    /**
     * Oldest first: marches out now, then the last few returned ones as battle reports. A march
     * has either `spawnId`, `encounterId` and `level`, `targetColonyId`, or `nodeId`.
     */
    marches: {
        id: string;
        spawnId: string | null;
        encounterId: string | null;
        level: number | null;
        targetColonyId: string | null;
        nodeId: string | null;
        target: Tile;
        army: Record<string, number>;
        phase: "outbound" | "gathering" | "returning" | "done";
        startedAt: string;
        arrivesAt: string;
        returnsAt: string;
        /**
         * Null until the march reaches its spawn, or leaves its node. While it gathers,
         * `returnsAt` is an estimate that a fight or a recall can change.
         */
        result: MarchResult | null;
    }[];
    /** Attacks on the colony still on their way, soonest first. */
    incoming: { marchId: string; attackerColonyId: string; arrivesAt: string }[];
    /** One per march slot (`marchLimit`); units in `defends` slots guard the colony at home. */
    formations: Formation[];
    /** How many marches may be out at once. */
    marchLimit: number;
    /** Most units in total one march may carry; null means no cap. */
    marchSize: number | null;
};

const times = (j: { startedAt: Date; endsAt: Date }) => ({
    startedAt: j.startedAt.toISOString(),
    endsAt: j.endsAt.toISOString(),
});

export function toView(pack: ContentPack, c: Colony): ColonyView {
    const { ratePerSecond, caps } = economy(pack, c.buildings, c.resources);
    const grants = grantsFor(pack, c, perkGrants(pack, c, c.resourcesAt));
    return {
        id: c.id,
        asOf: c.resourcesAt.toISOString(),
        position: c.position,
        size: pack.map.colonySize,
        role: c.role,
        resources: mapValues(c.resources, (amount, rid) => ({
            amount: Math.floor(amount),
            cap: caps[rid] ?? 0,
            // Net of consumption for the buildings running now; rounded to hide per-second float noise.
            perHour: Math.round((ratePerSecond[rid] ?? 0) * 3600 * 1e6) / 1e6,
        })),
        buildings: c.buildings,
        buildQueue: c.buildQueue.map((j) => ({
            buildingId: j.buildingId,
            targetLevel: j.targetLevel,
            ...times(j),
        })),
        units: c.units,
        wounded: c.wounded,
        hospitalCapacity: hospitalFor(pack, c.buildings).capacity,
        healQueue: c.healQueue.map((j) => ({ unitId: j.unitId, count: j.count, ...times(j) })),
        trainingQueue: c.trainingQueue.map((j) => ({
            unitId: j.unitId,
            count: j.count,
            ...times(j),
        })),
        research: c.research,
        researchQueue: c.researchQueue.map((j) => ({
            researchId: j.researchId,
            targetLevel: j.targetLevel,
            ...times(j),
        })),
        items: c.items,
        perks: activePerks(c, c.resourcesAt).map((p) => ({ itemId: p.itemId, ...times(p) })),
        queueLimits: {
            build: grants.buildQueues,
            training: grants.trainingQueues,
            research: grants.researchQueues,
        },
        marches: c.marches.map((m) => ({
            id: m.id,
            spawnId: m.spawnId,
            encounterId: m.encounterId,
            level: m.level,
            targetColonyId: m.targetColonyId,
            nodeId: m.nodeId,
            target: m.target,
            army: m.army,
            phase: marchPhase(m, c.resourcesAt),
            startedAt: m.startedAt.toISOString(),
            arrivesAt: m.arrivesAt.toISOString(),
            returnsAt: m.returnsAt.toISOString(),
            result: m.result,
        })),
        incoming: c.incoming
            .filter((a) => !a.result)
            .toSorted((a, b) => a.arrivesAt.getTime() - b.arrivesAt.getTime())
            .map((a) => ({
                marchId: a.marchId,
                attackerColonyId: a.attackerColonyId,
                arrivesAt: a.arrivesAt.toISOString(),
            })),
        formations: formationsAt(pack, c, c.resourcesAt),
        marchLimit: grants.marches,
        marchSize: grants.marchSize,
    };
}

/** The map as a client sees it: the grid and every spawn, up or depleted, as of `asOf`. */
export type MapView = {
    asOf: string;
    width: number;
    height: number;
    colonySize: number;
    /** Every colony, by its anchor (top-left) tile, so players can pick one to attack. */
    colonies: { id: string; x: number; y: number }[];
    spawns: {
        id: string;
        encounterId: string;
        level: number;
        x: number;
        y: number;
        up: boolean;
        /** When a depleted spawn comes back; null while it is up. */
        respawnsAt: string | null;
    }[];
    nodes: {
        id: string;
        resource: string;
        x: number;
        y: number;
        /** What the pool holds, not counting what a gathering march has collected so far. */
        left: number;
        /** The colony whose march holds the node now, or null. */
        occupiedBy: string | null;
        /** When an emptied node refills; null while it holds something. */
        respawnsAt: string | null;
    }[];
};

export class CreateAccount {
    constructor(private d: Deps) {}
    async execute(name: string): Promise<{ accountId: string; token: string }> {
        const account = { id: randomUUID(), name, createdAt: this.d.clock.now() };
        await this.d.uow.run((r) => r.accounts.create(account));
        return { accountId: account.id, token: await this.d.auth.issueToken(account.id) };
    }
}

export class FoundColony {
    constructor(private d: Deps) {}
    execute(accountId: string): Promise<ColonyView> {
        return this.d.uow.run(async (r) => {
            const colony = foundColony(
                this.d.pack,
                { id: randomUUID(), accountId },
                this.d.clock.now(),
                await r.colonies.positions()
            );
            await r.colonies.insert(colony);
            return toView(this.d.pack, colony);
        });
    }
}

function assertOwned(c: Colony | null, accountId: string): Colony {
    if (!c || c.accountId !== accountId) {
        throw CommonErrors.NOT_FOUND("colony not found");
    }
    return c;
}

const sources = (r: Repositories): SettleSources => ({
    colony: (id) => r.colonies.findById(id),
    spawnArrivals: (upTo, spawnIds) => r.spawns.arrivals(upTo, spawnIds),
    nodeArrivals: (upTo, nodeIds) => r.nodes.arrivals(upTo, nodeIds),
    attackResult: (marchId) => r.attacks.result(marchId),
    memberships: (colonyIds) => r.alliances.memberships(colonyIds),
});

/**
 * Settles a colony to now. Its unresolved marches' outcomes depend on other colonies: arrivals at
 * the same spawns, and the state of colonies it attacks (see settleWith).
 */
function settleAt(d: Deps, r: Repositories, c: Colony, now: Date): Promise<Colony> {
    return settleWith(d.pack, sources(r), c, now);
}

/** Read-only: state is derived on read and not written back. */
export class GetColony {
    constructor(private d: Deps) {}
    execute(accountId: string, colonyId: string): Promise<ColonyView> {
        return this.d.uow.run(async (r) => {
            const c = assertOwned(await r.colonies.findById(colonyId), accountId);
            return toView(this.d.pack, await settleAt(this.d, r, c, this.d.clock.now()));
        });
    }
}

export class StartUpgrade {
    constructor(private d: Deps) {}
    execute(accountId: string, colonyId: string, buildingId: string): Promise<ColonyView> {
        return this.d.uow.run(async (r) => {
            // The row lock serialises concurrent commands on one colony, so a second build
            // request sees the first one's queue and gets QUEUE_BUSY. `now` is read after the
            // lock so time never runs backwards relative to the write we waited for.
            const c = assertOwned(await r.colonies.findByIdForUpdate(colonyId), accountId);
            const now = this.d.clock.now();
            const settled = await settleAt(this.d, r, c, now);
            const next = startUpgrade(this.d.pack, settled, buildingId, now);
            await r.colonies.update(next);
            return toView(this.d.pack, next);
        });
    }
}

export class StartTraining {
    constructor(private d: Deps) {}
    execute(
        accountId: string,
        colonyId: string,
        unitId: string,
        count: number
    ): Promise<ColonyView> {
        return this.d.uow.run(async (r) => {
            // Same locking as StartUpgrade: serialise commands, then read the clock.
            const c = assertOwned(await r.colonies.findByIdForUpdate(colonyId), accountId);
            const now = this.d.clock.now();
            const settled = await settleAt(this.d, r, c, now);
            const next = startTraining(this.d.pack, settled, unitId, count, now);
            await r.colonies.update(next);
            return toView(this.d.pack, next);
        });
    }
}

export class StartHeal {
    constructor(private d: Deps) {}
    execute(
        accountId: string,
        colonyId: string,
        unitId: string,
        count: number
    ): Promise<ColonyView> {
        return this.d.uow.run(async (r) => {
            // Same locking as StartUpgrade: serialise commands, then read the clock.
            const c = assertOwned(await r.colonies.findByIdForUpdate(colonyId), accountId);
            const now = this.d.clock.now();
            const settled = await settleAt(this.d, r, c, now);
            const next = startHeal(this.d.pack, settled, unitId, count, now);
            await r.colonies.update(next);
            return toView(this.d.pack, next);
        });
    }
}

export class StartResearch {
    constructor(private d: Deps) {}
    execute(accountId: string, colonyId: string, researchId: string): Promise<ColonyView> {
        return this.d.uow.run(async (r) => {
            // Same locking as StartUpgrade: serialise commands, then read the clock.
            const c = assertOwned(await r.colonies.findByIdForUpdate(colonyId), accountId);
            const now = this.d.clock.now();
            const settled = await settleAt(this.d, r, c, now);
            const next = startResearch(this.d.pack, settled, researchId, now);
            await r.colonies.update(next);
            return toView(this.d.pack, next);
        });
    }
}

/** A march goes to a spawn, gathers at a node or attacks another colony. */
export type MarchTarget = { spawnId: string } | { nodeId: string } | { colonyId: string };

export class StartMarch {
    constructor(private d: Deps) {}
    execute(accountId: string, colonyId: string, to: MarchTarget, army: Army): Promise<ColonyView> {
        return this.d.uow.run(async (r) => {
            // Same locking as StartUpgrade: serialise commands, then read the clock.
            const c = assertOwned(await r.colonies.findByIdForUpdate(colonyId), accountId);
            const now = this.d.clock.now();
            const settled = await settleAt(this.d, r, c, now);
            const id = randomUUID();
            if ("spawnId" in to) {
                const next = startMarch(
                    this.d.pack,
                    settled,
                    { id, spawnId: to.spawnId },
                    army,
                    now
                );
                // Recorded before it can happen, so every later read of the spawn replays it.
                await r.spawns.addArrival(arrivalOf(next.marches.at(-1)!));
                await r.colonies.update(next);
                return toView(this.d.pack, next);
            }
            if ("nodeId" in to) {
                const next = startGather(
                    this.d.pack,
                    settled,
                    { id, nodeId: to.nodeId },
                    army,
                    now
                );
                // Recorded before it can arrive, so every later replay of the node sees it.
                await r.nodes.addArrival(nodeArrivalOf(next.id, next.marches.at(-1)!));
                await r.colonies.update(next);
                return toView(this.d.pack, next);
            }
            const found = await r.colonies.findById(to.colonyId);
            if (!found) {
                throw MarchErrors.UNKNOWN_COLONY(`unknown colony "${to.colonyId}"`);
            }
            // Settled to now only to see whether it is shielded; not saved.
            const target = await settleWith(this.d.pack, sources(r), found, now, "returns");
            const mine = await r.alliances.allianceOf(c.id);
            const allied = mine !== null && mine === (await r.alliances.allianceOf(target.id));
            const next = startAttack(this.d.pack, settled, { id, target, allied }, army, now);
            // Recorded on the defender before it can land, so every later settle of it lands it.
            await r.attacks.add(target.id, attackOf(this.d.pack, next, next.marches.at(-1)!));
            await r.colonies.update(next);
            return toView(this.d.pack, next);
        });
    }
}

export class RecallMarch {
    constructor(private d: Deps) {}
    execute(accountId: string, colonyId: string, marchId: string): Promise<ColonyView> {
        return this.d.uow.run(async (r) => {
            // Same locking as StartUpgrade: serialise commands, then read the clock.
            const c = assertOwned(await r.colonies.findByIdForUpdate(colonyId), accountId);
            const now = this.d.clock.now();
            const settled = await settleAt(this.d, r, c, now);
            const m = settled.marches.find((x) => x.id === marchId);
            const nodeArrivals = await nodeArrivalsFor(sources(r), settled, now);
            const next = recallMarch(
                this.d.pack,
                settled,
                marchId,
                now,
                "walk",
                nodeArrivals,
                await alliesAt(sources(r), nodeArrivals)
            );
            if (m?.nodeId && marchPhase(m, now) === "gathering") {
                // It leaves the node now, so only replays from now on see the change.
                await r.nodes.recall(marchId, now);
            } else {
                // The march turned around before arriving, so its arrival is still in the future
                // and no reader can have seen its outcome yet: deleting the row changes no
                // observed result, and later replays act as if it was never sent. Same
                // transaction, so a recall either fully happens or not at all.
                await (m?.targetColonyId
                    ? r.attacks.remove(marchId)
                    : m?.nodeId
                      ? r.nodes.removeArrival(marchId)
                      : r.spawns.removeArrival(marchId));
            }
            await r.colonies.update(next);
            return toView(this.d.pack, next);
        });
    }
}

export class UseItem {
    constructor(private d: Deps) {}
    execute(
        accountId: string,
        colonyId: string,
        itemId: string,
        use: UseItemOptions
    ): Promise<ColonyView> {
        return this.d.uow.run(async (r) => {
            // Same locking as StartUpgrade: serialise commands, then read the clock.
            const c = assertOwned(await r.colonies.findByIdForUpdate(colonyId), accountId);
            const now = this.d.clock.now();
            const settled = await settleAt(this.d, r, c, now);
            const next = useItem(this.d.pack, settled, itemId, now, use);
            await r.colonies.update(next);
            return toView(this.d.pack, next);
        });
    }
}

export class ChooseRole {
    constructor(private d: Deps) {}
    execute(accountId: string, colonyId: string, roleId: string): Promise<ColonyView> {
        return this.d.uow.run(async (r) => {
            // Same locking as StartUpgrade: serialise commands, then read the clock.
            const c = assertOwned(await r.colonies.findByIdForUpdate(colonyId), accountId);
            const now = this.d.clock.now();
            const next = chooseRole(this.d.pack, await settleAt(this.d, r, c, now), roleId, now);
            await r.colonies.update(next);
            return toView(this.d.pack, next);
        });
    }
}

export class SetFormation {
    constructor(private d: Deps) {}
    execute(
        accountId: string,
        colonyId: string,
        slot: number,
        formation: Formation
    ): Promise<ColonyView> {
        return this.d.uow.run(async (r) => {
            // Same locking as StartUpgrade: serialise commands, then read the clock.
            const c = assertOwned(await r.colonies.findByIdForUpdate(colonyId), accountId);
            const now = this.d.clock.now();
            const settled = await settleAt(this.d, r, c, now);
            const next = setFormation(this.d.pack, settled, slot, formation, now);
            await r.colonies.update(next);
            return toView(this.d.pack, next);
        });
    }
}

/** A colony's inbox as a client sees it, newest first. */
export type ReportsView = {
    reports: {
        id: string;
        type: string;
        at: string;
        payload: Record<string, unknown>;
        read: boolean;
    }[];
};

const toReportsView = (c: Colony): ReportsView => ({
    reports: c.reports.toReversed().map((r) => ({ ...r, at: r.at.toISOString() })),
});

/**
 * Settles a colony under its row lock and saves it if a march came home since the last save, so
 * the reports that return filed are kept. GetColony stays read-only: a report it would create is
 * recreated identically (same id, same `at`) by the next settle that does save, whether here or
 * on any other write path.
 */
async function settleAndSave(d: Deps, r: Repositories, accountId: string, colonyId: string) {
    const c = assertOwned(await r.colonies.findByIdForUpdate(colonyId), accountId);
    const settled = await settleAt(d, r, c, d.clock.now());
    if (settled.reports.some((x) => !c.reports.some((y) => y.id === x.id))) {
        await r.colonies.update(settled);
        return { ...settled, version: settled.version + 1 };
    }
    return c;
}

export class GetReports {
    constructor(private d: Deps) {}
    execute(accountId: string, colonyId: string): Promise<ReportsView> {
        return this.d.uow.run(async (r) =>
            toReportsView(await settleAndSave(this.d, r, accountId, colonyId))
        );
    }
}

export class MarkReportsRead {
    constructor(private d: Deps) {}
    execute(accountId: string, colonyId: string, ids: string[] | "all"): Promise<ReportsView> {
        return this.d.uow.run(async (r) => {
            // Settle first, so "all" also covers reports filed by returns not yet saved.
            const c = await settleAndSave(this.d, r, accountId, colonyId);
            const next = markReportsRead(c, ids);
            await r.colonies.update(next);
            return toReportsView(next);
        });
    }
}

/** Read-only: each spawn's state is replayed from every arrival up to now. */
export class GetMap {
    constructor(private d: Deps) {}
    execute(): Promise<MapView> {
        return this.d.uow.run(async (r) => {
            const now = this.d.clock.now();
            const arrivals = await r.spawns.arrivals(now);
            const nodeArrivals = await r.nodes.arrivals(now);
            const allied = await alliesAt(sources(r), nodeArrivals);
            const { width, height, colonySize, spawns, nodes } = this.d.pack.map;
            return {
                asOf: now.toISOString(),
                width,
                height,
                colonySize,
                colonies: await r.colonies.positions(),
                spawns: spawns.map((s) => {
                    const state = replaySpawn(this.d.pack, s.id, arrivals, now);
                    return {
                        id: s.id,
                        encounterId: s.encounterId,
                        level: s.level,
                        x: s.x,
                        y: s.y,
                        up: state.up,
                        respawnsAt: state.respawnsAt?.toISOString() ?? null,
                    };
                }),
                nodes: nodes.map((n) => {
                    const state = replayNode(this.d.pack, n.id, nodeArrivals, now, allied);
                    return {
                        id: n.id,
                        resource: n.resource,
                        x: n.x,
                        y: n.y,
                        left: state.left,
                        occupiedBy: state.occupant?.colonyId ?? null,
                        respawnsAt: state.respawnsAt?.toISOString() ?? null,
                    };
                }),
            };
        });
    }
}

/** An alliance as a client sees it; members in join order. */
export type AllianceView = {
    id: string;
    name: string;
    leaderColonyId: string;
    members: { colonyId: string; joinedAt: string }[];
    createdAt: string;
};

const toAllianceView = (a: Alliance): AllianceView => ({
    id: a.id,
    name: a.name,
    leaderColonyId: a.leaderColonyId,
    members: a.members.map((m) => ({ colonyId: m.colonyId, joinedAt: m.joinedAt.toISOString() })),
    createdAt: a.createdAt.toISOString(),
});

/** The caller's colony's alliance, or null. */
export type MembershipView = { alliance: AllianceView | null };

async function ownedColonyId(r: Repositories, accountId: string, colonyId: string) {
    return assertOwned(await r.colonies.findById(colonyId), accountId).id;
}

/** The colony's alliance, locked: NOT_IN_ALLIANCE if it has none. */
async function lockedAllianceOf(r: Repositories, colonyId: string) {
    const id = await r.alliances.allianceOf(colonyId);
    const a = id ? await r.alliances.findByIdForUpdate(id) : null;
    if (!a) {
        throw AllianceErrors.NOT_IN_ALLIANCE();
    }
    return a;
}

export class GetAlliance {
    constructor(private d: Deps) {}
    execute(allianceId: string): Promise<AllianceView> {
        return this.d.uow.run(async (r) => {
            const a = await r.alliances.findById(allianceId);
            if (!a) {
                throw AllianceErrors.UNKNOWN_ALLIANCE();
            }
            return toAllianceView(a);
        });
    }
}

export class GetMembership {
    constructor(private d: Deps) {}
    execute(accountId: string, colonyId: string): Promise<MembershipView> {
        return this.d.uow.run(async (r) => {
            const id = await r.alliances.allianceOf(await ownedColonyId(r, accountId, colonyId));
            const a = id ? await r.alliances.findById(id) : null;
            return { alliance: a && toAllianceView(a) };
        });
    }
}

/** Founds an alliance led by the colony. ALREADY_IN_ALLIANCE if it is in one. */
export class CreateAlliance {
    constructor(private d: Deps) {}
    execute(accountId: string, colonyId: string, name: string): Promise<AllianceView> {
        return this.d.uow.run(async (r) => {
            const id = await ownedColonyId(r, accountId, colonyId);
            if (await r.alliances.allianceOf(id)) {
                throw AllianceErrors.ALREADY_IN_ALLIANCE();
            }
            const a = createAlliance({ id: randomUUID(), name }, id, this.d.clock.now());
            await r.alliances.insert(a);
            return toAllianceView(a);
        });
    }
}

/** Joins an alliance, under its lock so two joins can't pass the size cap together. */
export class JoinAlliance {
    constructor(private d: Deps) {}
    execute(accountId: string, colonyId: string, allianceId: string): Promise<AllianceView> {
        return this.d.uow.run(async (r) => {
            const id = await ownedColonyId(r, accountId, colonyId);
            const a = await r.alliances.findByIdForUpdate(allianceId);
            if (!a) {
                throw AllianceErrors.UNKNOWN_ALLIANCE();
            }
            if (await r.alliances.allianceOf(id)) {
                throw AllianceErrors.ALREADY_IN_ALLIANCE();
            }
            const now = this.d.clock.now();
            const next = joinAlliance(this.d.pack, a, id, now);
            await r.alliances.update(next, now);
            return toAllianceView(next);
        });
    }
}

/** Leaves the colony's alliance; the last member out disbands it. */
export class LeaveAlliance {
    constructor(private d: Deps) {}
    execute(accountId: string, colonyId: string): Promise<MembershipView> {
        return this.d.uow.run(async (r) => {
            const id = await ownedColonyId(r, accountId, colonyId);
            const a = await lockedAllianceOf(r, id);
            const next = leaveAlliance(a, id);
            const now = this.d.clock.now();
            await (next ? r.alliances.update(next, now) : r.alliances.remove(a.id, now));
            return { alliance: null };
        });
    }
}

/** The leader removes a member from the colony's alliance. */
export class KickMember {
    constructor(private d: Deps) {}
    execute(accountId: string, colonyId: string, memberColonyId: string): Promise<AllianceView> {
        return this.d.uow.run(async (r) => {
            const id = await ownedColonyId(r, accountId, colonyId);
            const next = kickMember(await lockedAllianceOf(r, id), id, memberColonyId);
            await r.alliances.update(next, this.d.clock.now());
            return toAllianceView(next);
        });
    }
}

/** How many arrival rows a prune deleted, by table. */
export type PruneCounts = {
    /** Colonies settled and saved because they still waited on something past the margin. */
    settledColonies: number;
    spawnArrivals: number;
    nodeArrivals: number;
    colonyAttacks: number;
    /** Alliance stints that ended before every node arrival left. */
    memberships: number;
};

/**
 * Deletes arrival rows no replay can need again (see the README's "Pruning arrival rows"). A
 * spawn's rows are cut at spawnPruneBefore and a node's at nodePruneBefore, each limited to
 * `margin` before now and to the earliest arrival of any saved march that has no result yet; an
 * attack goes once both sides have saved past it. Each step (one target, or the attacks) runs
 * alone (see UnitOfWork.runAlone), so no request is part-way through a read when rows it loads
 * go: one that loaded a march without a result, just before another saved it, finishes first.
 * Requests wait only for one short step. Safe to run at any time and from several servers.
 */
export class PruneArrivals {
    constructor(private d: Deps) {}
    async execute(marginMs: number): Promise<PruneCounts> {
        const counts: PruneCounts = {
            settledColonies: 0,
            spawnArrivals: 0,
            nodeArrivals: 0,
            colonyAttacks: 0,
            memberships: 0,
        };
        const horizon = new Date(this.d.clock.now().getTime() - marginMs);
        // A colony nobody reads keeps its marches without a result, and those would hold every
        // later row at their targets forever. Settle and save each such colony, exactly as its
        // player's next request would: the same results, saved now instead.
        const stale = await this.d.uow.run((r) => r.colonies.staleIds(horizon));
        for (const id of stale) {
            // Locked for update, as a player's write path does, so no save races it.
            counts.settledColonies += await this.d.uow.run(async (r) => {
                const c = await r.colonies.findByIdForUpdate(id);
                if (!c) {
                    return 0;
                }
                await r.colonies.update(await settleAt(this.d, r, c, this.d.clock.now()));
                return 1;
            });
        }
        const limitFor = (pending: Map<string, Date>, id: string) => {
            const p = pending.get(id);
            return p && p < horizon ? p : horizon;
        };
        for (const s of this.d.pack.map.spawns) {
            counts.spawnArrivals += await this.d.uow.runAlone(async (r) => {
                const limit = limitFor(await r.colonies.pendingSince("spawn"), s.id);
                const rows = await r.spawns.arrivals(limit, [s.id]);
                const cut = spawnPruneBefore(this.d.pack, s.id, rows, limit);
                return cut ? r.spawns.removeBefore(s.id, cut) : 0;
            });
        }
        for (const n of this.d.pack.map.nodes) {
            counts.nodeArrivals += await this.d.uow.runAlone(async (r) => {
                const limit = limitFor(await r.colonies.pendingSince("node"), n.id);
                const rows = await r.nodes.arrivals(limit, [n.id]);
                const allied = await alliesAt(sources(r), rows);
                const cut = nodePruneBefore(this.d.pack, n.id, rows, limit, allied);
                return cut ? r.nodes.removeBefore(n.id, cut) : 0;
            });
        }
        // Replays only ask who was allied at the node arrivals left and at attacks whose result
        // isn't stored yet, so a stint that ended before all of them can't matter again.
        counts.memberships = await this.d.uow.runAlone(async (r) => {
            const needed = [await r.nodes.earliest(), await r.attacks.earliestPending(), horizon];
            const before = Math.min(...needed.flatMap((d) => (d ? [d.getTime()] : [])));
            return r.alliances.pruneMemberships(new Date(before));
        });
        // An attack is needed until the defender has stored its result and the attacker's march
        // has saved one too: only then can neither side ask for it again.
        counts.colonyAttacks = await this.d.uow.runAlone((r) => r.attacks.prune(horizon));
        return counts;
    }
}

export function createServices(d: Deps) {
    return {
        auth: d.auth,
        createAccount: new CreateAccount(d),
        foundColony: new FoundColony(d),
        getColony: new GetColony(d),
        startUpgrade: new StartUpgrade(d),
        startTraining: new StartTraining(d),
        startHeal: new StartHeal(d),
        startResearch: new StartResearch(d),
        startMarch: new StartMarch(d),
        recallMarch: new RecallMarch(d),
        useItem: new UseItem(d),
        chooseRole: new ChooseRole(d),
        setFormation: new SetFormation(d),
        getReports: new GetReports(d),
        markReportsRead: new MarkReportsRead(d),
        getMap: new GetMap(d),
        pruneArrivals: new PruneArrivals(d),
        getAlliance: new GetAlliance(d),
        getMembership: new GetMembership(d),
        createAlliance: new CreateAlliance(d),
        joinAlliance: new JoinAlliance(d),
        leaveAlliance: new LeaveAlliance(d),
        kickMember: new KickMember(d),
    };
}
export type Services = ReturnType<typeof createServices>;
