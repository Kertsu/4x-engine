import type { AdminAuditEntry } from "./admin-audit.js";

/** What operators changed. Entries are only ever added. */
export type AdminAuditRepository = {
    /** Adds the entry. It takes no lock that anyone waits for, so it fits anywhere in a work. */
    add(entry: AdminAuditEntry): Promise<void>;
};
