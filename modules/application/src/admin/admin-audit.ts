import { randomUUID } from "node:crypto";

import {
    ADMIN_ACTIONS,
    type AdminAction,
    type AdminAuditEntry,
    type Repositories,
} from "@4x-engine/core";

/** What an admin use case says of its change; the rest of the entry follows from it. */
export type AdminWrite = Pick<AdminAuditEntry, "at" | "actor" | "targetId" | "details"> & {
    action: AdminAction;
};

/**
 * Records an operator's change in the unit of work that makes it, so that both are saved or
 * neither is. Every admin use case that changes something calls it once; one that finds nothing
 * to change doesn't.
 */
export function recordAdminWrite(
    { adminAudit }: Pick<Repositories, "adminAudit">,
    write: AdminWrite
): Promise<void> {
    return adminAudit.add({
        ...write,
        id: randomUUID(),
        targetType: ADMIN_ACTIONS[write.action],
    });
}
