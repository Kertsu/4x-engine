import type { Report } from "./report.js";

/** A report and the base whose inbox it goes to. */
export type FiledReport = { baseId: string; report: Report };

/** How many reports a base's inbox hides: at least one. */
export type HiddenReports = { baseId: string; count: number };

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
    /**
     * Adds a report that others can cause again and again to each base's inbox, where it takes the
     * place of one before it: the one of its type whose payload has the same value under `key`,
     * or else, in an inbox that shows KEPT_REPEATED_REPORTS of its type, the oldest of those. So
     * neither one player nor many together can push the other reports out. It is unread, whatever
     * `id` a reader marks from before.
     *
     * One goes for one that comes, so an inbox never gets shorter; one that has more of the type,
     * from a server of an older version, keeps as many. In each inbox the new one is dated no
     * earlier than the one it replaces, so no report that the inbox had hidden shows again. An old
     * one that is hidden stays for maintenance, so this reads no more than the inboxes show,
     * however many reports they hide.
     *
     * The caller holds a lock that everyone who replaces a report of this type in one of these
     * inboxes takes, or two at once could both stay: that of the base it goes to, or of the
     * alliance whose members it goes to, since a base is in one alliance at a time. It needs no
     * lock on the members. The step waits for a reader who is marking the old report read, and for
     * maintenance deleting it when it was hidden a moment ago; neither takes another lock after
     * that. The `id` has to be new.
     */
    replace(baseIds: ReadonlyArray<string>, report: Report, key: string): Promise<void>;
    /** Marks the base's reports with these ids read, or every one with "all". Ignores unknown ids. */
    markRead(baseId: string, ids: ReadonlyArray<string> | "all"): Promise<void>;
    /** The bases whose inbox hides reports, and how many each hides. */
    hiddenCounts(): Promise<Array<HiddenReports>>;
    /**
     * Deletes up to `limit` reports that these bases' inboxes don't show any more, and
     * returns how many. An inbox never gets shorter, so one that is filed again after this stays
     * hidden too. It passes over a report that another transaction holds.
     */
    pruneHidden(baseIds: ReadonlyArray<string>, limit: number): Promise<number>;
};
