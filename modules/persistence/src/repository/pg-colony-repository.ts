import {
    ColonyErrors,
    CommonErrors,
    type ArrivalTarget,
    type Colony,
    type ColonyPosition,
    type ColonyRepository,
} from "@4x-engine/core";
import { and, asc, eq, isNotNull, isNull, lt, min } from "drizzle-orm";

import type { Executor } from "../config/database.js";
import { uniqueViolation } from "../error/postgres-errors.js";
import {
    fromAttackRow,
    fromColonyRow,
    fromJobRows,
    fromMarchRow,
    fromReportRow,
    toColonyRow,
    toJobRows,
    toMarchRow,
    toReportRow,
    type ColonyRow,
} from "../mapper/colony-mapper.js";
import * as schema from "../schema.js";

/** Two colonies may not share a tile; see the colonies table. */
const POSITION_CONSTRAINT = "colonies_position_key";

/**
 * Colonies and the parts stored in their own tables: marches, reports, queue jobs, and the
 * attacks on them. Marches, reports and jobs are few per colony, so they are rewritten as a set
 * on every save rather than diffed.
 */
export class PgColonyRepository implements ColonyRepository {
    constructor(private readonly db: Executor) {}

    async insert(colony: Colony): Promise<void> {
        try {
            await this.db.insert(schema.colonies).values(toColonyRow(colony));
        } catch (error) {
            const constraint = uniqueViolation(error);

            if (constraint === POSITION_CONSTRAINT) {
                throw CommonErrors.CONFLICT("another colony took this tile; try again");
            }
            if (constraint !== null) {
                throw ColonyErrors.COLONY_LIMIT_REACHED();
            }
            throw error;
        }

        await this.saveChildren(colony);
    }

    async findById(id: string): Promise<Colony | null> {
        const [row] = await this.db
            .select()
            .from(schema.colonies)
            .where(eq(schema.colonies.id, id));

        return this.withChildren(row);
    }

    async findByIdForUpdate(id: string): Promise<Colony | null> {
        const [row] = await this.db
            .select()
            .from(schema.colonies)
            .where(eq(schema.colonies.id, id))
            .for("update");

        return this.withChildren(row);
    }

    async update(colony: Colony): Promise<void> {
        const updated = await this.db
            .update(schema.colonies)
            .set({ ...toColonyRow(colony), version: colony.version + 1 })
            .where(
                and(eq(schema.colonies.id, colony.id), eq(schema.colonies.version, colony.version))
            )
            .returning({ id: schema.colonies.id });

        if (updated.length === 0) {
            throw CommonErrors.CONFLICT("colony was modified concurrently");
        }

        await this.saveChildren(colony);
    }

    async pendingSince(target: ArrivalTarget): Promise<Map<string, Date>> {
        const targetId = target === "spawn" ? schema.marches.spawnId : schema.marches.nodeId;
        const rows = await this.db
            .select({ targetId, earliest: min(schema.marches.arrivesAt) })
            .from(schema.marches)
            .where(and(isNotNull(targetId), isNull(schema.marches.result)))
            .groupBy(targetId);

        return new Map(rows.map((row) => [row.targetId!, row.earliest!]));
    }

    async staleIds(before: Date): Promise<string[]> {
        const marches = schema.marches;
        const attacks = schema.colonyAttacks;

        const rows = await this.db
            .select({ id: marches.colonyId })
            .from(marches)
            .where(and(isNull(marches.result), lt(marches.arrivesAt, before)))
            .union(
                this.db
                    .select({ id: attacks.defenderColonyId })
                    .from(attacks)
                    .where(and(isNull(attacks.result), lt(attacks.arrivesAt, before)))
            );

        return rows.map((row) => row.id);
    }

    positions(): Promise<ColonyPosition[]> {
        return this.db
            .select({ id: schema.colonies.id, x: schema.colonies.x, y: schema.colonies.y })
            .from(schema.colonies);
    }

    private async withChildren(row: ColonyRow | undefined): Promise<Colony | null> {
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
        const pendingAttacks = await this.db
            .select()
            .from(schema.colonyAttacks)
            .where(
                and(
                    eq(schema.colonyAttacks.defenderColonyId, row.id),
                    isNull(schema.colonyAttacks.result)
                )
            );

        return {
            ...fromColonyRow(row),
            ...fromJobRows(jobs),
            marches: marches.map(fromMarchRow),
            reports: reports.map(fromReportRow),
            incoming: pendingAttacks.map(fromAttackRow),
            // Event progress and memberships are not stored yet.
            events: [],
            memberships: [],
        };
    }

    private async saveChildren(colony: Colony) {
        await this.saveLandedAttacks(colony);
        await this.saveMarches(colony);
        await this.saveReports(colony);
        await this.saveJobs(colony);
    }

    /** Stores the result of each attack this colony's settle has landed; set once, never changed. */
    private async saveLandedAttacks(colony: Colony) {
        for (const attack of colony.incoming.filter((incoming) => incoming.result)) {
            await this.db
                .update(schema.colonyAttacks)
                .set({ result: attack.result })
                .where(
                    and(
                        eq(schema.colonyAttacks.marchId, attack.marchId),
                        isNull(schema.colonyAttacks.result)
                    )
                );
        }
    }

    /** Replaces the colony's march rows; the list is short, so a rewrite beats diffing. */
    private async saveMarches(colony: Colony) {
        await this.db.delete(schema.marches).where(eq(schema.marches.colonyId, colony.id));

        if (colony.marches.length > 0) {
            await this.db
                .insert(schema.marches)
                .values(colony.marches.map((march) => toMarchRow(colony.id, march)));
        }
    }

    /** Same as saveMarches: the inbox is capped at KEPT_REPORTS rows, so a rewrite is cheap. */
    private async saveReports(colony: Colony) {
        await this.db.delete(schema.reports).where(eq(schema.reports.colonyId, colony.id));

        if (colony.reports.length > 0) {
            await this.db
                .insert(schema.reports)
                .values(colony.reports.map((report) => toReportRow(colony.id, report)));
        }
    }

    /** Same as saveMarches: a few jobs per colony at most. */
    private async saveJobs(colony: Colony) {
        await this.db.delete(schema.queueJobs).where(eq(schema.queueJobs.colonyId, colony.id));

        const rows = toJobRows(colony);
        if (rows.length > 0) {
            await this.db.insert(schema.queueJobs).values(rows);
        }
    }
}
