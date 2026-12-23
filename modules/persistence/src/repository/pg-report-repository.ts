import {
    KEPT_REPEATED_REPORTS,
    KEPT_REPORTS,
    type FiledReport,
    type Report,
    type ReportRepository,
} from "@4x-engine/core";
import { and, count, desc, eq, gt, inArray, not, sql } from "drizzle-orm";

import type { Executor } from "../config/database.js";
import { fromReportRow, toReportRow } from "../mapper/report-mapper.js";
import { reports } from "../schema.js";

/** One statement takes 65,535 parameters at most, and a report has six. */
const ROWS_PER_INSERT = 5000;

export class PgReportRepository implements ReportRepository {
    constructor(private readonly db: Executor) {}

    async inbox(baseId: string): Promise<Array<Report>> {
        const rows = await this.db
            .select()
            .from(reports)
            .where(eq(reports.baseId, baseId))
            .orderBy(desc(reports.at), desc(reports.id))
            .limit(KEPT_REPORTS);

        return rows.map(fromReportRow);
    }

    async add(filed: ReadonlyArray<FiledReport>): Promise<void> {
        if (filed.length === 0) {
            return;
        }

        // An insert waits for another that is adding the same report. With the bases in one order,
        // two that add the same reports to several bases can't wait for each other.
        const rows = filed
            .map(({ baseId, report }) => toReportRow(baseId, report))
            .toSorted((left, right) => compareIds(left.baseId, right.baseId));
        for (let start = 0; start < rows.length; start += ROWS_PER_INSERT) {
            await this.db
                .insert(reports)
                .values(rows.slice(start, start + ROWS_PER_INSERT))
                .onConflictDoNothing();
        }
    }

    async replace(baseIds: ReadonlyArray<string>, report: Report, key: string): Promise<void> {
        // A hidden one never shows again, so only what each inbox shows is read, by the inbox's
        // index: a base may have any number of others until maintenance deletes them. Asked for one
        // "base_id", Postgres expects an inbox of average size and may read all of it to sort it.
        // Asked for a range it can't know the size of, it goes through the index and stops.
        const old = sql`
            select inbox.base_id, replaced.id
            from unnest(${sql.param(baseIds)}::uuid[]) as inbox (base_id)
            cross join lateral (
                select id from (
                    select id, at, payload ->> ${key} = ${report.payload[key]} as same_key,
                        count(*) over () as shown_count
                    from (
                        select id, type, at, payload from ${reports}
                        where base_id between inbox.base_id and inbox.base_id
                        order by base_id desc, at desc, id desc limit ${KEPT_REPORTS}
                    ) shown
                    where type = ${report.type}
                ) same_type
                where same_key or shown_count >= ${KEPT_REPEATED_REPORTS}
                order by same_key desc nulls last, at, id limit 1
            ) replaced
        `;
        const replaced = await this.db
            .delete(reports)
            // Materialized, so that it runs once: when Postgres takes the table for empty, it may
            // else run it again for every report there.
            .where(
                sql`(${reports.baseId}, ${reports.id}) in (
                    with old as materialized (${old}) select base_id, id from old
                )`
            )
            .returning({ baseId: reports.baseId, at: reports.at });
        const replacedAt = new Map(replaced.map(({ baseId, at }) => [baseId, at]));

        await this.add(
            baseIds.map((baseId) => {
                // Another server's clock may have been ahead.
                const earlier = replacedAt.get(baseId);
                const at = earlier && earlier > report.at ? earlier : report.at;
                return { baseId, report: { ...report, at } };
            })
        );
    }

    async markRead(baseId: string, ids: ReadonlyArray<string> | "all"): Promise<void> {
        await this.db
            .update(reports)
            .set({ read: true })
            .where(
                and(
                    eq(reports.baseId, baseId),
                    not(reports.read),
                    ids === "all" ? undefined : inArray(reports.id, [...ids])
                )
            );
    }

    /**
     * Runs beside requests, so it passes over rows one of them has locked (it is marking them
     * read) instead of waiting, and leaves them for the next pass.
     */
    async pruneHidden(): Promise<number> {
        const crowded = this.db
            .select({ baseId: reports.baseId })
            .from(reports)
            .groupBy(reports.baseId)
            .having(gt(count(), KEPT_REPORTS))
            .as("crowded");
        const hidden = this.db
            .select({ baseId: reports.baseId, id: reports.id })
            .from(reports)
            .where(eq(reports.baseId, crowded.baseId))
            .orderBy(desc(reports.at), desc(reports.id))
            .offset(KEPT_REPORTS)
            .as("hidden");
        const removable = this.db
            .select({ baseId: reports.baseId, id: reports.id })
            .from(crowded)
            .innerJoinLateral(hidden, sql`true`)
            .innerJoin(reports, and(eq(reports.baseId, hidden.baseId), eq(reports.id, hidden.id)))
            .for("update", { of: reports, skipLocked: true });

        const { rowCount } = await this.db
            .delete(reports)
            .where(sql`(${reports.baseId}, ${reports.id}) in ${removable}`);
        return rowCount ?? 0;
    }
}

function compareIds(left: string, right: string): number {
    return left < right ? -1 : left > right ? 1 : 0;
}
