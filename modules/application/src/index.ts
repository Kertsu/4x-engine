import { randomUUID } from "node:crypto";

import {
    CommonErrors,
    economy,
    foundColony,
    grantsFor,
    marchPhase,
    settle,
    startMarch,
    startTraining,
    startUpgrade,
    type Army,
    type Authenticator,
    type CombatResult,
    type Clock,
    type Colony,
    type ContentPack,
    type UnitOfWork,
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
    resources: Record<string, { amount: number; cap: number; perHour: number }>;
    buildings: Record<string, number>;
    buildQueue: {
        buildingId: string;
        targetLevel: number;
        startedAt: string;
        endsAt: string;
    } | null;
    units: Record<string, number>;
    trainingQueue: {
        unitId: string;
        count: number;
        startedAt: string;
        endsAt: string;
    } | null;
    /** Oldest first: marches out now, then the last few returned ones as battle reports. */
    marches: {
        id: string;
        encounterId: string;
        level: number;
        army: Record<string, number>;
        phase: "outbound" | "returning" | "done";
        startedAt: string;
        arrivesAt: string;
        returnsAt: string;
        /** Null until the march reaches the encounter. */
        result: CombatResult | null;
    }[];
    /** How many marches may be out at once. */
    marchLimit: number;
    /** Most units in total one march may carry; null means no cap. */
    marchSize: number | null;
};

export function toView(pack: ContentPack, c: Colony): ColonyView {
    const { ratePerSecond, caps } = economy(pack, c.buildings, c.resources);
    const grants = grantsFor(pack, c.buildings);
    return {
        id: c.id,
        asOf: c.resourcesAt.toISOString(),
        resources: mapValues(c.resources, (amount, rid) => ({
            amount: Math.floor(amount),
            cap: caps[rid] ?? 0,
            // Net of consumption for the buildings running now; rounded to hide per-second float noise.
            perHour: Math.round((ratePerSecond[rid] ?? 0) * 3600 * 1e6) / 1e6,
        })),
        buildings: c.buildings,
        buildQueue: c.buildQueue && {
            buildingId: c.buildQueue.buildingId,
            targetLevel: c.buildQueue.targetLevel,
            startedAt: c.buildQueue.startedAt.toISOString(),
            endsAt: c.buildQueue.endsAt.toISOString(),
        },
        units: c.units,
        trainingQueue: c.trainingQueue && {
            unitId: c.trainingQueue.unitId,
            count: c.trainingQueue.count,
            startedAt: c.trainingQueue.startedAt.toISOString(),
            endsAt: c.trainingQueue.endsAt.toISOString(),
        },
        marches: c.marches.map((m) => ({
            id: m.id,
            encounterId: m.encounterId,
            level: m.level,
            army: m.army,
            phase: marchPhase(m, c.resourcesAt),
            startedAt: m.startedAt.toISOString(),
            arrivesAt: m.arrivesAt.toISOString(),
            returnsAt: m.returnsAt.toISOString(),
            result: m.result,
        })),
        marchLimit: grants.marches,
        marchSize: grants.marchSize,
    };
}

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
                this.d.clock.now()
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

/** Read-only: state is derived on read and not written back. */
export class GetColony {
    constructor(private d: Deps) {}
    execute(accountId: string, colonyId: string): Promise<ColonyView> {
        return this.d.uow.run(async (r) => {
            const c = assertOwned(await r.colonies.findById(colonyId), accountId);
            return toView(this.d.pack, settle(this.d.pack, c, this.d.clock.now()));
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
            const next = startUpgrade(this.d.pack, c, buildingId, this.d.clock.now());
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
            const next = startTraining(this.d.pack, c, unitId, count, this.d.clock.now());
            await r.colonies.update(next);
            return toView(this.d.pack, next);
        });
    }
}

export class StartMarch {
    constructor(private d: Deps) {}
    execute(
        accountId: string,
        colonyId: string,
        target: { encounterId: string; level: number },
        army: Army
    ): Promise<ColonyView> {
        return this.d.uow.run(async (r) => {
            // Same locking as StartUpgrade: serialise commands, then read the clock.
            const c = assertOwned(await r.colonies.findByIdForUpdate(colonyId), accountId);
            const next = startMarch(
                this.d.pack,
                c,
                { id: randomUUID(), ...target },
                army,
                this.d.clock.now()
            );
            await r.colonies.update(next);
            return toView(this.d.pack, next);
        });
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
        startMarch: new StartMarch(d),
    };
}
export type Services = ReturnType<typeof createServices>;
