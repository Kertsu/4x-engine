import type { AdminAuditEntry, AdminAuditQuery, AdminAuditRepository } from "@4x-engine/core";
import { and, desc, eq, sql } from "drizzle-orm";

import type { Executor } from "../config/database.js";
import { adminAudit } from "../schema.js";

export class PgAdminAuditRepository implements AdminAuditRepository {
    constructor(private readonly db: Executor) {}

    async add(entry: AdminAuditEntry): Promise<void> {
        await this.db.insert(adminAudit).values(entry);
    }

    async page({
        targetType,
        targetId,
        actor,
        after,
        limit,
    }: AdminAuditQuery): Promise<Array<AdminAuditEntry>> {
        return this.db
            .select()
            .from(adminAudit)
            .where(
                and(
                    targetType === undefined ? undefined : eq(adminAudit.targetType, targetType),
                    targetId === undefined ? undefined : eq(adminAudit.targetId, targetId),
                    actor === undefined ? undefined : eq(adminAudit.actor, actor),
                    after
                        ? sql`(${adminAudit.at}, ${adminAudit.id}) < (${after.at}, ${after.id})`
                        : undefined
                )
            )
            .orderBy(desc(adminAudit.at), desc(adminAudit.id))
            .limit(limit);
    }
}
