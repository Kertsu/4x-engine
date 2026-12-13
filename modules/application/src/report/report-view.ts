import type { Colony } from "@4x-engine/core";

export type ReportView = {
    id: string;
    type: string;
    at: string;
    payload: Record<string, unknown>;
    read: boolean;
};

/** A colony's inbox as a client sees it, newest first. */
export type ReportsView = { reports: Array<ReportView> };

export function toReportsView(colony: Colony): ReportsView {
    return {
        reports: colony.reports
            .toReversed()
            .map((report) => ({ ...report, at: report.at.toISOString() })),
    };
}
