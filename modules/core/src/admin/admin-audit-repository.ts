import type { AdminAuditEntry } from "./admin-audit.js";

/** An entry's place in the log, which is ordered by time and then id, newest first. */
export type AdminAuditCursor = Pick<AdminAuditEntry, "at" | "id">;

/** Which entries to read: those that match every filter given. */
export type AdminAuditFilter = Partial<Pick<AdminAuditEntry, "targetType" | "targetId" | "actor">>;

export type AdminAuditQuery = AdminAuditFilter & {
    /** After this one, for the next page. */
    after: AdminAuditCursor | null;
    limit: number;
};

/** What operators changed. Entries are only ever added. */
export type AdminAuditRepository = {
    /** Adds the entry. It takes no lock that anyone waits for, so it fits anywhere in a work. */
    add(entry: AdminAuditEntry): Promise<void>;
    /** Entries, newest first. */
    page(query: AdminAuditQuery): Promise<Array<AdminAuditEntry>>;
};
