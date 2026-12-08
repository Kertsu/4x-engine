import { fileURLToPath } from "node:url";

import {
    ColonyErrors,
    CommonErrors,
    type Account,
    type AccountRepository,
    type Colony,
    type ColonyRepository,
    type Repositories,
    type SpawnArrival,
    type SpawnRepository,
    type UnitOfWork,
} from "@4x-engine/core";
import { and, asc, eq, inArray, lte } from "drizzle-orm";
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
type Children = "marches" | "reports" | "buildQueue" | "trainingQueue" | "researchQueue";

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
): Pick<Colony, "buildQueue" | "trainingQueue" | "researchQueue"> {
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
        return {
            ...fromRow(row),
            ...queuesFrom(jobs),
            marches: marches.map((m: MarchRow) => ({
                id: m.id,
                spawnId: m.spawnId,
                encounterId: m.encounterId,
                level: m.level,
                target: { x: m.targetX, y: m.targetY },
                army: m.army,
                modifiers: m.modifiers,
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
        };
    }
    /** Replaces the colony's march rows; the list is short, so a rewrite beats diffing. */
    private async saveMarches(c: Colony) {
        await this.db.delete(schema.marches).where(eq(schema.marches.colonyId, c.id));
        if (c.marches.length > 0) {
            await this.db.insert(schema.marches).values(
                c.marches.map(({ target, ...m }) => ({
                    ...m,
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
    private async saveChildren(c: Colony) {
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
    positions() {
        return this.db.select({ x: schema.colonies.x, y: schema.colonies.y }).from(schema.colonies);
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

export class PgUnitOfWork implements UnitOfWork {
    constructor(private db: Db) {}
    run<T>(work: (repos: Repositories) => Promise<T>): Promise<T> {
        return this.db.transaction((tx) =>
            work({
                accounts: new PgAccountRepository(tx),
                colonies: new PgColonyRepository(tx),
                spawns: new PgSpawnRepository(tx),
            })
        );
    }
}
