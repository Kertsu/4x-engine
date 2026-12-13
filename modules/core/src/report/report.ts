/**
 * One entry in a colony's inbox. `type` is a generic string such as `march.fought`; `payload` is
 * JSON whose shape depends on the type. `at` is when it happened, not when it was first read.
 */
export type Report = {
    id: string;
    type: string;
    at: Date;
    payload: Record<string, unknown>;
    read: boolean;
    /** Transient subjects requested by the report writer; resolved before the report is saved. */
    profileColonyIds?: Array<string>;
};

/** Reports kept per colony; once past it, the oldest are dropped. */
export const KEPT_REPORTS = 50;

/**
 * Files a new unread report at the end of the inbox, replacing one with the same id, so filing
 * the same event twice keeps one report. Drops the oldest past KEPT_REPORTS.
 */
export function fileReport(reports: Array<Report>, report: Omit<Report, "read">): Array<Report> {
    const filed: Report = { ...report, read: false };

    return [...reports.filter((existing) => existing.id !== filed.id), filed].slice(-KEPT_REPORTS);
}

/** Marks the given reports read, or every report with "all". Unknown ids are ignored. */
export function markRead(reports: Array<Report>, ids: Array<string> | "all"): Array<Report> {
    const isPicked = ids === "all" ? () => true : (report: Report) => ids.includes(report.id);

    return reports.map((report) => (isPicked(report) ? { ...report, read: true } : report));
}
