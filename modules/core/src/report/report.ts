/**
 * One entry in a base's inbox. `type` is a generic string such as `march.fought`; `payload` is
 * JSON whose shape depends on the type. `at` is when it happened, not when it was first read.
 */
export type Report = {
    id: string;
    type: string;
    at: Date;
    payload: Record<string, unknown>;
    read: boolean;
    /** Transient subjects requested by the report writer; resolved before the report is saved. */
    profileBaseIds?: Array<string>;
};

/** Reports an inbox shows; older ones are hidden, and maintenance deletes them. */
export const KEPT_REPORTS = 50;

/**
 * Reports of one type an inbox shows when others can cause them again and again (see
 * ReportRepository.replace), so that they leave room for the rest.
 */
export const KEPT_REPEATED_REPORTS = 10;

/**
 * Adds a new unread report to the ones filed since the base was loaded (see Base.reports). Filing
 * an id twice keeps the first, here and in the inbox, where the save adds only ids it doesn't
 * have. The rule that files a report makes sure its event happens once; nothing here remembers a
 * report that maintenance has deleted.
 */
export function fileReport(reports: Array<Report>, report: Omit<Report, "read">): Array<Report> {
    return reports.some((filed) => filed.id === report.id)
        ? reports
        : [...reports, { ...report, read: false }];
}
