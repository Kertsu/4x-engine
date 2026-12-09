import { fileURLToPath } from "node:url";

import {
    AllianceErrors,
    ColonyErrors,
    type Alliance,
    type AllianceRepository,
    type Membership,
    CommonErrors,
    type Account,
    type AccountRepository,
    type Colony,
    type ColonyRepository,
    type AttackRepository,
    type IncomingAttack,
    type MarchResult,
    type NodeArrival,
    type NodeRepository,
    type Repositories,
    type SpawnArrival,
    type SpawnRepository,
    type UnitOfWork,
} from "@4x-engine/core";
import {
    and,
    asc,
    eq,
    inArray,
    isNotNull,
    isNull,
    lt,
    lte,
    min,
    notExists,
    notInArray,
    sql,
} from "drizzle-orm";
import { drizzle, type NodePgDatabase } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { Pool } from "pg";

import * as schema from "./schema.js";

export { schema };
export type Db = NodePgDatabase<typeof schema>;
/** A connection or an open transaction; repositories work on either. */
type Executor = Pick<Db, "select" | "insert" | "update" | "delete">;

export function connect(url: string): { db: Db; close: () => Promise<void> } {
    const pool = new Pool({ connectionString: url });
    return { db: drizzle(pool, { schema }), close: () => pool.end() };
}

export async function runMigrations(db: Db): Promise<void> {
    await migrate(db, { migrationsFolder: fileURLToPath(new URL("../drizzle", import.meta.url)) });
}

export class PgAccountRepository implements AccountRepository {
    constructor(private db: Executor) {}
    async create(a: Account) {
        await this.db.insert(schema.accounts).values(a);
    }
    async findById(id: string) {
        const [row] = await this.db
            .select()
            .from(schema.accounts)
            .where(eq(schema.accounts.id, id));
        return row ?? null;
    }
}

/** The constraint of a Postgres unique_violation, possibly wrapped by Drizzle in `cause`. */
function uniqueViolation(e: unknown): string | null {
    for (let err = e; err instanceof Error; err = err.cause) {
        if ("code" in err && err.code === "23505") {
            return "constraint" in err ? String(err.constraint) : "";
        }
    }
    return null;
}

type ColonyRow = typeof schema.colonies.$inferSelect;

/** Parts of a colony stored in their own tables. */
type Children =
    | "marches"
    | "reports"
    | "buildQueue"
    | "trainingQueue"
    | "healQueue"
    | "researchQueue"
    | "incoming";

function toRow(c: Omit<Colony, Children>): ColonyRow {
    return {
        id: c.id,
        accountId: c.accountId,
        x: c.position.x,
        y: c.position.y,
        role: c.role,
        formations: c.formations,
        resources: c.resources,
        resourcesAt: c.resourcesAt,
        buildings: c.buildings,
        version: c.version,
        units: c.units,
        wounded: c.wounded,
        research: c.research,
        items: c.items,
        perks: c.perks.map((p) => ({
            itemId: p.itemId,
            startedAt: p.startedAt.toISOString(),
            endsAt: p.endsAt.toISOString(),
        })),
    };
}

function fromRow(r: ColonyRow): Omit<Colony, Children> {
    return {
        id: r.id,
        accountId: r.accountId,
        position: { x: r.x, y: r.y },
        role: r.role,
        formations: r.formations,
        resources: r.resources,
        resourcesAt: r.resourcesAt,
        buildings: r.buildings,
        version: r.version,
        units: r.units,
        wounded: r.wounded,
        research: r.research,
        items: r.items,
        perks: r.perks.map((p) => ({
            itemId: p.itemId,
            startedAt: new Date(p.startedAt),
            endsAt: new Date(p.endsAt),
        })),
    };
}

type JobRow = typeof schema.queueJobs.$inferSelect;

const times = (j: { startedAt: Date; endsAt: Date }) => ({
    startedAt: j.startedAt,
    endsAt: j.endsAt,
});

function jobRows(c: Colony): JobRow[] {
    const rows = (
        kind: JobRow["kind"],
        jobs: { target: string; amount: number; startedAt: Date; endsAt: Date }[]
    ) => jobs.map((j, position) => ({ colonyId: c.id, kind, position, ...j }));
    return [
        ...rows(
            "build",
            c.buildQueue.map((j) => ({ target: j.buildingId, amount: j.targetLevel, ...times(j) }))
        ),
        ...rows(
            "training",
            c.trainingQueue.map((j) => ({ target: j.unitId, amount: j.count, ...times(j) }))
        ),
        ...rows(
            "heal",
            c.healQueue.map((j) => ({ target: j.unitId, amount: j.count, ...times(j) }))
        ),
        ...rows(
            "research",
            c.researchQueue.map((j) => ({
                target: j.researchId,
                amount: j.targetLevel,
                ...times(j),
            }))
        ),
    ];
}

function queuesFrom(
    rows: JobRow[]
): Pick<Colony, "buildQueue" | "trainingQueue" | "healQueue" | "researchQueue"> {
    const of = (kind: JobRow["kind"]) => rows.filter((j) => j.kind === kind);
    return {
        buildQueue: of("build").map((j) => ({
            buildingId: j.target,
            targetLevel: j.amount,
            ...times(j),
        })),
        trainingQueue: of("training").map((j) => ({
            unitId: j.target,
            count: j.amount,
            ...times(j),
        })),
        healQueue: of("heal").map((j) => ({ unitId: j.target, count: j.amount, ...times(j) })),
        researchQueue: of("research").map((j) => ({
            researchId: j.target,
            targetLevel: j.amount,
            ...times(j),
        })),
    };
}

type MarchRow = typeof schema.marches.$inferSelect;

export class PgColonyRepository implements ColonyRepository {
    constructor(private db: Executor) {}
    private async withMarches(row: ColonyRow | undefined): Promise<Colony | null> {
        if (!row) {
            return null;
        }
        const marches = await this.db
            .select()
            .from(schema.marches)
            .where(eq(schema.marches.colonyId, row.id))
            .orderBy(asc(schema.marches.startedAt), asc(schema.marches.id));
        const reports = await this.db
            .select()
            .from(schema.reports)
            .where(eq(schema.reports.colonyId, row.id))
            .orderBy(asc(schema.reports.at), asc(schema.reports.id));
        const jobs = await this.db
            .select()
            .from(schema.queueJobs)
            .where(eq(schema.queueJobs.colonyId, row.id))
            .orderBy(asc(schema.queueJobs.position));
        const attacks = await this.db
            .select()
            .from(schema.colonyAttacks)
            .where(
                and(
                    eq(schema.colonyAttacks.defenderColonyId, row.id),
                    isNull(schema.colonyAttacks.result)
                )
            );
        return {
            ...fromRow(row),
            ...queuesFrom(jobs),
            marches: marches.map((m: MarchRow) => ({
                id: m.id,
                spawnId: m.spawnId,
                encounterId: m.encounterId,
                level: m.level,
                targetColonyId: m.targetColonyId,
                nodeId: m.nodeId,
                target: { x: m.targetX, y: m.targetY },
                army: m.army,
                modifiers: m.modifiers,
                gather: m.gather && {
                    ...m.gather,
                    recalledAt: m.gather.recalledAt ? new Date(m.gather.recalledAt) : null,
                },
                startedAt: m.startedAt,
                arrivesAt: m.arrivesAt,
                returnsAt: m.returnsAt,
                result: m.result,
                returned: m.returned,
            })),
            reports: reports.map((r) => ({
                id: r.id,
                type: r.type,
                at: r.at,
                payload: r.payload,
                read: r.read,
            })),
            incoming: attacks.map((a) => ({
                marchId: a.marchId,
                attackerColonyId: a.attackerColonyId,
                arrivesAt: a.arrivesAt,
                army: a.army,
                modifiers: a.modifiers,
                loadPercent: a.loadPercent,
                result: a.result,
            })),
        };
    }
    /** Replaces the colony's march rows; the list is short, so a rewrite beats diffing. */
    private async saveMarches(c: Colony) {
        await this.db.delete(schema.marches).where(eq(schema.marches.colonyId, c.id));
        if (c.marches.length > 0) {
            await this.db.insert(schema.marches).values(
                c.marches.map(({ target, gather, ...m }) => ({
                    ...m,
                    gather: gather && {
                        ...gather,
                        recalledAt: gather.recalledAt?.toISOString() ?? null,
                    },
                    targetX: target.x,
                    targetY: target.y,
                    colonyId: c.id,
                }))
            );
        }
    }
    /** Same as saveMarches: the inbox is capped at KEPT_REPORTS rows, so a rewrite is cheap. */
    private async saveReports(c: Colony) {
        await this.db.delete(schema.reports).where(eq(schema.reports.colonyId, c.id));
        if (c.reports.length > 0) {
            await this.db
                .insert(schema.reports)
                .values(c.reports.map((r) => ({ ...r, colonyId: c.id })));
        }
    }
    /** Same as saveMarches: a few jobs per colony at most. */
    private async saveJobs(c: Colony) {
        await this.db.delete(schema.queueJobs).where(eq(schema.queueJobs.colonyId, c.id));
        const rows = jobRows(c);
        if (rows.length > 0) {
            await this.db.insert(schema.queueJobs).values(rows);
        }
    }
    /** Stores the result of each attack this colony's settle has landed; set once, never changed. */
    private async saveLanded(c: Colony) {
        for (const a of c.incoming.filter((x) => x.result)) {
            await this.db
                .update(schema.colonyAttacks)
                .set({ result: a.result })
                .where(
                    and(
                        eq(schema.colonyAttacks.marchId, a.marchId),
                        isNull(schema.colonyAttacks.result)
                    )
                );
        }
    }
    private async saveChildren(c: Colony) {
        await this.saveLanded(c);
        await this.saveMarches(c);
        await this.saveReports(c);
        await this.saveJobs(c);
    }
    async insert(c: Colony) {
        try {
            await this.db.insert(schema.colonies).values(toRow(c));
        } catch (e) {
            const constraint = uniqueViolation(e);
            if (constraint === "colonies_position_key") {
                throw CommonErrors.CONFLICT("another colony took this tile; try again");
            }
            if (constraint !== null) {
                throw ColonyErrors.COLONY_LIMIT_REACHED();
            }
            throw e;
        }
        await this.saveChildren(c);
    }
    async findById(id: string) {
        const [row] = await this.db
            .select()
            .from(schema.colonies)
            .where(eq(schema.colonies.id, id));
        return this.withMarches(row);
    }
    async findByIdForUpdate(id: string) {
        const [row] = await this.db
            .select()
            .from(schema.colonies)
            .where(eq(schema.colonies.id, id))
            .for("update");
        return this.withMarches(row);
    }
    async update(c: Colony) {
        const updated = await this.db
            .update(schema.colonies)
            .set({ ...toRow(c), version: c.version + 1 })
            .where(and(eq(schema.colonies.id, c.id), eq(schema.colonies.version, c.version)))
            .returning({ id: schema.colonies.id });
        if (updated.length === 0) {
            throw CommonErrors.CONFLICT("colony was modified concurrently");
        }
        await this.saveChildren(c);
    }
    async pendingSince(target: "spawn" | "node") {
        const id = target === "spawn" ? schema.marches.spawnId : schema.marches.nodeId;
        const rows = await this.db
            .select({ id, at: min(schema.marches.arrivesAt) })
            .from(schema.marches)
            .where(and(isNotNull(id), isNull(schema.marches.result)))
            .groupBy(id);
        return new Map(rows.map((r) => [r.id!, r.at!]));
    }
    async staleIds(before: Date) {
        const m = schema.marches;
        const a = schema.colonyAttacks;
        const rows = await this.db
            .select({ id: m.colonyId })
            .from(m)
            .where(and(isNull(m.result), lt(m.arrivesAt, before)))
            .union(
                this.db
                    .select({ id: a.defenderColonyId })
                    .from(a)
                    .where(and(isNull(a.result), lt(a.arrivesAt, before)))
            );
        return rows.map((r) => r.id);
    }
    positions() {
        return this.db
            .select({ id: schema.colonies.id, x: schema.colonies.x, y: schema.colonies.y })
            .from(schema.colonies);
    }
}

export class PgSpawnRepository implements SpawnRepository {
    constructor(private db: Executor) {}
    async addArrival(a: SpawnArrival) {
        await this.db.insert(schema.spawnArrivals).values(a);
    }
    async removeArrival(marchId: string) {
        await this.db.delete(schema.spawnArrivals).where(eq(schema.spawnArrivals.marchId, marchId));
    }
    async removeBefore(spawnId: string, before: Date) {
        const gone = await this.db
            .delete(schema.spawnArrivals)
            .where(
                and(
                    eq(schema.spawnArrivals.spawnId, spawnId),
                    lt(schema.spawnArrivals.arrivesAt, before)
                )
            )
            .returning({ id: schema.spawnArrivals.marchId });
        return gone.length;
    }
    arrivals(upTo: Date, spawnIds?: string[]): Promise<SpawnArrival[]> {
        if (spawnIds?.length === 0) {
            return Promise.resolve([]);
        }
        const at = lte(schema.spawnArrivals.arrivesAt, upTo);
        return this.db
            .select()
            .from(schema.spawnArrivals)
            .where(spawnIds ? and(at, inArray(schema.spawnArrivals.spawnId, spawnIds)) : at);
    }
}

export class PgNodeRepository implements NodeRepository {
    constructor(private db: Executor) {}
    async addArrival(a: NodeArrival) {
        await this.db.insert(schema.nodeArrivals).values(a);
    }
    async removeArrival(marchId: string) {
        await this.db.delete(schema.nodeArrivals).where(eq(schema.nodeArrivals.marchId, marchId));
    }
    async removeBefore(nodeId: string, before: Date) {
        const gone = await this.db
            .delete(schema.nodeArrivals)
            .where(
                and(
                    eq(schema.nodeArrivals.nodeId, nodeId),
                    lt(schema.nodeArrivals.arrivesAt, before)
                )
            )
            .returning({ id: schema.nodeArrivals.marchId });
        return gone.length;
    }
    async earliest() {
        const [row] = await this.db
            .select({ at: min(schema.nodeArrivals.arrivesAt) })
            .from(schema.nodeArrivals);
        return row?.at ?? null;
    }
    async recall(marchId: string, at: Date) {
        await this.db
            .update(schema.nodeArrivals)
            .set({ recalledAt: at })
            .where(eq(schema.nodeArrivals.marchId, marchId));
    }
    arrivals(upTo: Date, nodeIds?: string[]): Promise<NodeArrival[]> {
        if (nodeIds?.length === 0) {
            return Promise.resolve([]);
        }
        const at = lte(schema.nodeArrivals.arrivesAt, upTo);
        return this.db
            .select()
            .from(schema.nodeArrivals)
            .where(nodeIds ? and(at, inArray(schema.nodeArrivals.nodeId, nodeIds)) : at);
    }
}

export class PgAttackRepository implements AttackRepository {
    constructor(private db: Executor) {}
    async add(defenderColonyId: string, a: IncomingAttack) {
        await this.db.insert(schema.colonyAttacks).values({
            marchId: a.marchId,
            defenderColonyId,
            attackerColonyId: a.attackerColonyId,
            arrivesAt: a.arrivesAt,
            army: a.army,
            modifiers: a.modifiers,
            loadPercent: a.loadPercent,
        });
    }
    async remove(marchId: string) {
        await this.db.delete(schema.colonyAttacks).where(eq(schema.colonyAttacks.marchId, marchId));
    }
    async prune(before: Date) {
        const a = schema.colonyAttacks;
        const unresolved = this.db
            .select({ id: schema.marches.id })
            .from(schema.marches)
            .where(and(eq(schema.marches.id, a.marchId), isNull(schema.marches.result)));
        const gone = await this.db
            .delete(a)
            .where(and(isNotNull(a.result), lt(a.arrivesAt, before), notExists(unresolved)))
            .returning({ id: a.marchId });
        return gone.length;
    }
    async earliestPending() {
        const a = schema.colonyAttacks;
        const [row] = await this.db
            .select({ at: min(a.arrivesAt) })
            .from(a)
            .where(isNull(a.result));
        return row?.at ?? null;
    }
    async result(marchId: string): Promise<MarchResult | null> {
        const [row] = await this.db
            .select({ result: schema.colonyAttacks.result })
            .from(schema.colonyAttacks)
            .where(eq(schema.colonyAttacks.marchId, marchId));
        return row?.result ?? null;
    }
}

export class PgAllianceRepository implements AllianceRepository {
    constructor(private db: Executor) {}
    private async withMembers(
        row: typeof schema.alliances.$inferSelect | undefined
    ): Promise<Alliance | null> {
        if (!row) {
            return null;
        }
        const m = schema.allianceMemberships;
        const members = await this.db
            .select({ colonyId: m.colonyId, joinedAt: m.joinedAt })
            .from(m)
            .where(and(eq(m.allianceId, row.id), isNull(m.leftAt)))
            .orderBy(asc(m.joinedAt), asc(m.id));
        return { ...row, members };
    }
    /** Starts stints; a colony already in an alliance breaks the unique index. */
    private async join(allianceId: string, members: Alliance["members"]) {
        if (members.length === 0) {
            return;
        }
        try {
            await this.db
                .insert(schema.allianceMemberships)
                .values(members.map((x) => ({ ...x, allianceId })));
        } catch (e) {
            if (uniqueViolation(e) !== null) {
                throw AllianceErrors.ALREADY_IN_ALLIANCE();
            }
            throw e;
        }
    }
    /** Ends the alliance's open stints at `at`, except those of `keep`. */
    private async end(allianceId: string, at: Date, keep: string[] = []) {
        const m = schema.allianceMemberships;
        await this.db
            .update(m)
            .set({ leftAt: at })
            .where(
                and(
                    eq(m.allianceId, allianceId),
                    isNull(m.leftAt),
                    keep.length > 0 ? notInArray(m.colonyId, keep) : undefined
                )
            );
    }
    async insert(a: Alliance) {
        const { members, ...row } = a;
        await this.db.insert(schema.alliances).values(row);
        await this.join(a.id, members);
    }
    async findById(id: string) {
        const [row] = await this.db
            .select()
            .from(schema.alliances)
            .where(eq(schema.alliances.id, id));
        return this.withMembers(row);
    }
    async findByIdForUpdate(id: string) {
        const [row] = await this.db
            .select()
            .from(schema.alliances)
            .where(eq(schema.alliances.id, id))
            .for("update");
        return this.withMembers(row);
    }
    async allianceOf(colonyId: string) {
        const m = schema.allianceMemberships;
        const [row] = await this.db
            .select({ id: m.allianceId })
            .from(m)
            .where(and(eq(m.colonyId, colonyId), isNull(m.leftAt)));
        return row?.id ?? null;
    }
    async update(a: Alliance, at: Date) {
        const m = schema.allianceMemberships;
        const open = await this.db
            .select({ colonyId: m.colonyId })
            .from(m)
            .where(and(eq(m.allianceId, a.id), isNull(m.leftAt)));
        await this.db
            .update(schema.alliances)
            .set({ leaderColonyId: a.leaderColonyId })
            .where(eq(schema.alliances.id, a.id));
        const ids = a.members.map((x) => x.colonyId);
        await this.end(a.id, at, ids);
        const had = new Set(open.map((x) => x.colonyId));
        await this.join(
            a.id,
            a.members.filter((x) => !had.has(x.colonyId))
        );
    }
    async remove(id: string, at: Date) {
        await this.end(id, at);
        await this.db.delete(schema.alliances).where(eq(schema.alliances.id, id));
    }
    async memberships(colonyIds: string[]): Promise<Membership[]> {
        if (colonyIds.length === 0) {
            return [];
        }
        const m = schema.allianceMemberships;
        return this.db
            .select({
                colonyId: m.colonyId,
                allianceId: m.allianceId,
                joinedAt: m.joinedAt,
                leftAt: m.leftAt,
            })
            .from(m)
            .where(inArray(m.colonyId, colonyIds));
    }
    async pruneMemberships(before: Date) {
        const m = schema.allianceMemberships;
        const gone = await this.db.delete(m).where(lt(m.leftAt, before)).returning({ id: m.id });
        return gone.length;
    }
}

/** Advisory lock key: every unit of work holds it shared, runAlone holds it exclusively. */
const WORK_LOCK = 4_000_000_001;

export class PgUnitOfWork implements UnitOfWork {
    constructor(private db: Db) {}
    run<T>(work: (repos: Repositories) => Promise<T>): Promise<T> {
        return this.locked("pg_advisory_xact_lock_shared", work);
    }
    runAlone<T>(work: (repos: Repositories) => Promise<T>): Promise<T> {
        return this.locked("pg_advisory_xact_lock", work);
    }
    private locked<T>(
        fn: "pg_advisory_xact_lock_shared" | "pg_advisory_xact_lock",
        work: (repos: Repositories) => Promise<T>
    ): Promise<T> {
        return this.db.transaction(async (tx) => {
            await tx.execute(sql`select ${sql.raw(fn)}(${WORK_LOCK})`);
            return work({
                accounts: new PgAccountRepository(tx),
                colonies: new PgColonyRepository(tx),
                spawns: new PgSpawnRepository(tx),
                nodes: new PgNodeRepository(tx),
                attacks: new PgAttackRepository(tx),
                alliances: new PgAllianceRepository(tx),
            });
        });
    }
}
