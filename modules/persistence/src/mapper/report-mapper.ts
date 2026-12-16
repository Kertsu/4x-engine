import type { Report } from "@4x-engine/core";

import type { reports } from "../schema.js";

type ReportRow = typeof reports.$inferSelect;

export function fromReportRow(row: ReportRow): Report {
    return { id: row.id, type: row.type, at: row.at, payload: row.payload, read: row.read };
}

export function toReportRow(baseId: string, report: Report): typeof reports.$inferInsert {
    if (report.profileBaseIds) {
        throw new Error(`Report ${report.id} has unresolved profiles`);
    }
    return { ...report, baseId };
}
