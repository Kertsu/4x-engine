import type { Report } from "@4x-engine/core";

export type ReportView = {
    id: string;
    type: string;
    at: string;
    payload: Record<string, unknown>;
    read: boolean;
};

/** A base's inbox as a client sees it, newest first. */
export type ReportsView = { reports: Array<ReportView> };

export function toReportsView(inbox: Array<Report>): ReportsView {
    return {
        reports: inbox.map((report) => ({ ...report, at: report.at.toISOString() })),
    };
}
