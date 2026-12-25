import type { GrantParts, GrantState } from "@4x-engine/core";
import { sql, type SQL } from "drizzle-orm";
import type { PgColumn } from "drizzle-orm/pg-core";

import { fromStoredPerks, type BaseRow, type JobRow } from "../mapper/base-mapper.js";
import * as schema from "../schema.js";

/** A job that raises a building or research, as risesOf builds it. */
type StoredRise = [
    baseId: string,
    kind: JobRow["kind"],
    target: string,
    slot: number | null,
    level: number,
    endsAt: string,
];

/** The columns of the parts that a question about grants needs; the others aren't there. */
type GrantRow = Partial<
    Pick<BaseRow, "role" | "perks" | "foundedAt" | "beginnerProtectionForfeitedAt">
> & {
    /** Levels in the order of the parts' ids; null for one the base has no entry for. */
    buildings?: Array<Array<number> | null>;
    research?: Array<number | null>;
    /** Those of all rows, on the first one only; null on the others and when there are none. */
    rises?: Array<StoredRise> | null;
};

/**
 * The columns of `bases` to select as `granting` for `parts`, for withGrantStates to read: none in
 * a pack without a source that matters. `where` is the select's own condition, on `bases` alone.
 */
export function grantColumns(parts: GrantParts, where: SQL | undefined) {
    const { bases } = schema;
    const { buildingIds, researchIds } = parts;

    return {
        ...(parts.role && { role: bases.role }),
        ...(parts.perks && { perks: bases.perks }),
        ...(parts.beginnerProtection && {
            foundedAt: bases.foundedAt,
            beginnerProtectionForfeitedAt: bases.beginnerProtectionForfeitedAt,
        }),
        ...(buildingIds.length > 0 && {
            buildings: levelsOf<Array<number>>(bases.buildings, buildingIds),
        }),
        ...(researchIds.length > 0 && {
            research: levelsOf<number>(bases.research, researchIds),
        }),
        ...(buildingIds.length + researchIds.length > 0 && { rises: risesOf(parts, where) }),
    };
}

/**
 * The entries of these ids, in their order. Reading all that a base has would take several times
 * as long for a whole map.
 */
function levelsOf<Level>(column: PgColumn, ids: ReadonlyArray<string>) {
    const entries = ids.map((id) => sql`${column} -> ${id}::text`);
    return sql<Array<Level | null>>`to_json(array[${sql.join(entries, sql`, `)}])`;
}

/**
 * The jobs in the queues of all selected bases that raise one of the parts, in queue order. They
 * come in one list on the first row. The list is an uncorrelated subquery, so Postgres reads it
 * once, through the jobs' index on these bases, whatever its statistics say. A subquery per base
 * takes about half as long again for a whole map, and a join can compare every base with every job.
 */
function risesOf(
    { buildingIds, researchIds }: GrantParts,
    where: SQL | undefined
): SQL<Array<StoredRise> | null> {
    const { bases, queueJobs } = schema;
    return sql`case when row_number() over () = 1 then (
        select json_agg(
            json_build_array(
                job.base_id, job.kind, job.target, job.slot, job.amount, job.ends_at
            ) order by job.position
        )
        from ${queueJobs} as job
        where job.base_id = any(array(select ${bases}.id from ${bases} where ${where})) and (
            (job.kind = 'build' and job.target = any(${sql.param(buildingIds)}::text[]))
            or (job.kind = 'research' and job.target = any(${sql.param(researchIds)}::text[]))
        )
    ) end`;
}

/**
 * Rows that selected the `grantColumns` of `parts` as `granting`, with what unsettledGrantsAt
 * needs in its place. A part that wasn't read is empty: in this pack it doesn't matter.
 */
export function withGrantStates<Row extends { id: string; vipPoints: number; granting?: GrantRow }>(
    { buildingIds, researchIds }: GrantParts,
    rows: ReadonlyArray<Row>
) {
    const rises = new Map<string, Array<StoredRise>>(rows.map(({ id }) => [id, []]));
    for (const rise of rows.flatMap(({ granting }) => granting?.rises ?? [])) {
        rises.get(rise[0])?.push(rise);
    }

    return rows.map(({ granting = {}, ...row }) => {
        const { perks = [], buildings, research } = granting;
        const grantState: GrantState = {
            vipPoints: row.vipPoints,
            role: granting.role ?? null,
            foundedAt: granting.foundedAt ?? null,
            beginnerProtectionForfeitedAt: granting.beginnerProtectionForfeitedAt ?? null,
            perks: fromStoredPerks(perks),
            buildings: Object.fromEntries(
                buildingIds.map((id, index) => [id, buildings?.[index] ?? []])
            ),
            research: Object.fromEntries(
                researchIds.map((id, index) => [id, research?.[index] ?? 0])
            ),
            ...queuesOf(rises.get(row.id) ?? []),
        };
        return { ...row, grantState };
    });
}

function queuesOf(rises: Array<StoredRise>): Pick<GrantState, "buildQueue" | "researchQueue"> {
    const ofKind = (wanted: JobRow["kind"]) => rises.filter(([, kind]) => kind === wanted);

    return {
        buildQueue: ofKind("build").map(([, , buildingId, slot, targetLevel, endsAt]) => ({
            buildingId,
            slot: slot ?? 0,
            targetLevel,
            endsAt: new Date(endsAt),
        })),
        researchQueue: ofKind("research").map(([, , researchId, , targetLevel, endsAt]) => ({
            researchId,
            targetLevel,
            endsAt: new Date(endsAt),
        })),
    };
}
