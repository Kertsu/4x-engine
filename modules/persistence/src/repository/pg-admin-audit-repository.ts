import type { AdminAuditEntry, AdminAuditRepository } from "@4x-engine/core";

import type { Executor } from "../config/database.js";
import { adminAudit } from "../schema.js";

export class PgAdminAuditRepository implements AdminAuditRepository {
    constructor(private readonly db: Executor) {}

    async add(entry: AdminAuditEntry): Promise<void> {
        await this.db.insert(adminAudit).values(entry);
    }
}
