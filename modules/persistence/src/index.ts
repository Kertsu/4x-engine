import { fileURLToPath } from "node:url";

import {
    ColonyErrors,
    CommonErrors,
    type Account,
    type AccountRepository,
    type Colony,
    type ColonyRepository,
    type Repositories,
    type UnitOfWork,
} from "@4x-engine/core";
import { and, eq } from "drizzle-orm";
import { drizzle, type NodePgDatabase } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { Pool } from "pg";

import * as schema from "./schema.js";

export { schema };
export type Db = NodePgDatabase<typeof schema>;
/** A connection or an open transaction; repositories work on either. */
type Executor = Pick<Db, "select" | "insert" | "update">;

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

/** Postgres unique_violation, possibly wrapped by Drizzle in `cause`. */
function isUniqueViolation(e: unknown): boolean {
    for (let err = e; err instanceof Error; err = err.cause) {
        if ("code" in err && err.code === "23505") {
            return true;
        }
    }
    return false;
}

type ColonyRow = typeof schema.colonies.$inferSelect;

function toRow(c: Colony): ColonyRow {
    const q = c.buildQueue;
    const t = c.trainingQueue;
    return {
        id: c.id,
        accountId: c.accountId,
        resources: c.resources,
        resourcesAt: c.resourcesAt,
        buildings: c.buildings,
        version: c.version,
        buildBuildingId: q?.buildingId ?? null,
        buildTargetLevel: q?.targetLevel ?? null,
        buildStartedAt: q?.startedAt ?? null,
        buildEndsAt: q?.endsAt ?? null,
        units: c.units,
        trainUnitId: t?.unitId ?? null,
        trainCount: t?.count ?? null,
        trainStartedAt: t?.startedAt ?? null,
        trainEndsAt: t?.endsAt ?? null,
    };
}

function fromRow(r: ColonyRow): Colony {
    return {
        id: r.id,
        accountId: r.accountId,
        resources: r.resources,
        resourcesAt: r.resourcesAt,
        buildings: r.buildings,
        version: r.version,
        buildQueue: r.buildBuildingId
            ? {
                  buildingId: r.buildBuildingId,
                  targetLevel: r.buildTargetLevel!,
                  startedAt: r.buildStartedAt!,
                  endsAt: r.buildEndsAt!,
              }
            : null,
        units: r.units,
        trainingQueue: r.trainUnitId
            ? {
                  unitId: r.trainUnitId,
                  count: r.trainCount!,
                  startedAt: r.trainStartedAt!,
                  endsAt: r.trainEndsAt!,
              }
            : null,
    };
}

export class PgColonyRepository implements ColonyRepository {
    constructor(private db: Executor) {}
    async insert(c: Colony) {
        try {
            await this.db.insert(schema.colonies).values(toRow(c));
        } catch (e) {
            if (isUniqueViolation(e)) {
                throw ColonyErrors.COLONY_LIMIT_REACHED();
            }
            throw e;
        }
    }
    async findById(id: string) {
        const [row] = await this.db
            .select()
            .from(schema.colonies)
            .where(eq(schema.colonies.id, id));
        return row ? fromRow(row) : null;
    }
    async findByIdForUpdate(id: string) {
        const [row] = await this.db
            .select()
            .from(schema.colonies)
            .where(eq(schema.colonies.id, id))
            .for("update");
        return row ? fromRow(row) : null;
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
    }
}

export class PgUnitOfWork implements UnitOfWork {
    constructor(private db: Db) {}
    run<T>(work: (repos: Repositories) => Promise<T>): Promise<T> {
        return this.db.transaction((tx) =>
            work({ accounts: new PgAccountRepository(tx), colonies: new PgColonyRepository(tx) })
        );
    }
}
