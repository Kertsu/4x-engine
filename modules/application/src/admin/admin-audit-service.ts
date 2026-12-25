import type {
    AdminAuditCursor,
    AdminAuditEntry,
    AdminAuditFilter,
    UnitOfWork,
} from "@4x-engine/core";

/** How many entries a page of the log has. */
export const AUDIT_PAGE_SIZE = 50;

/** An entry as an operator sees it. */
export type AdminAuditView = Omit<AdminAuditEntry, "at"> & { at: string };

/** One page of the log, and where the next starts (null: none). */
export type AdminAuditPage = { entries: Array<AdminAuditView>; next: AdminAuditCursor | null };

/** Shows operators what operators changed. Each change is recorded by the use case that makes it. */
export class AdminAuditService {
    constructor(private readonly unitOfWork: UnitOfWork) {}

    /**
     * The changes that match every filter given, newest first, AUDIT_PAGE_SIZE a page, from after
     * `after`, the `next` of the page before. Of those of the same moment the highest id comes
     * first, so pages go on across them, and one made while an operator pages on moves no other.
     */
    async list(filter: AdminAuditFilter, after: AdminAuditCursor | null): Promise<AdminAuditPage> {
        const found = await this.unitOfWork.run(({ adminAudit }) =>
            adminAudit.page({ ...filter, after, limit: AUDIT_PAGE_SIZE + 1 })
        );

        const page = found.slice(0, AUDIT_PAGE_SIZE);
        const last = page.at(-1);
        return {
            entries: page.map((entry) => ({ ...entry, at: entry.at.toISOString() })),
            next: found.length > page.length && last ? { at: last.at, id: last.id } : null,
        };
    }
}
