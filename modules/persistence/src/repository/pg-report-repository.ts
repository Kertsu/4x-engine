import {
    KEPT_REPORTS,
    type FiledReport,
    type Report,
    type ReportRepository,
} from "@4x-engine/core";
import { and, desc, eq, inArray, not } from "drizzle-orm";

import type { Executor } from "../config/database.js";
import { fromReportRow, toReportRow } from "../mapper/report-mapper.js";
import { reports } from "../schema.js";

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
        await this.db.insert(reports).values(rows).onConflictDoNothing();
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
}

function compareIds(left: string, right: string): number {
    return left < right ? -1 : left > right ? 1 : 0;
}
