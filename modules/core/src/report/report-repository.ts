import type { Report } from "./report.js";

/** A report and the base whose inbox it goes to. */
export type FiledReport = { baseId: string; report: Report };

export type ReportRepository = {
    /** The base's newest KEPT_REPORTS reports, newest first; those at the same time by id. */
    inbox(baseId: string): Promise<Array<Report>>;
    /**
     * Adds reports to their bases' inboxes. One whose id the base already has changes nothing, so
     * it stays as it was and stays read. Needs no lock on the bases and takes none: a report that
     * is all that happens to a base is added here, without loading or saving the base. Reports
     * filed by a rule on a base go through `BaseRepository.update` instead.
     */
    add(filed: ReadonlyArray<FiledReport>): Promise<void>;
    /** Marks the base's reports with these ids read, or every one with "all". Ignores unknown ids. */
    markRead(baseId: string, ids: ReadonlyArray<string> | "all"): Promise<void>;
    /**
     * Deletes the reports no inbox shows any more and returns how many. An inbox never gets
     * shorter, so one that is filed again after this stays hidden too.
     */
    pruneHidden(): Promise<number>;
};
