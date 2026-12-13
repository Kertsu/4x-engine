import type { AllianceBuildHelpRepository, BuildHelp, BuildHelpRequest } from "@4x-engine/core";
import { and, asc, eq, gt, isNull, sql } from "drizzle-orm";

import type { Executor } from "../config/database.js";
import { allianceMemberships, queueJobs } from "../schema.js";

export class PgAllianceBuildHelpRepository implements AllianceBuildHelpRepository {
    constructor(private readonly db: Executor) {}

    async listActive(allianceId: string, now: Date): Promise<Array<BuildHelpRequest>> {
        return this.activeRequests(allianceId, now).orderBy(
            asc(queueJobs.endsAt),
            asc(queueJobs.colonyId),
            asc(queueJobs.position)
        );
    }

    async findActive(
        allianceId: string,
        requestId: string,
        now: Date
    ): Promise<BuildHelpRequest | null> {
        const [request] = await this.activeRequests(allianceId, now, requestId).limit(1);
        return request ?? null;
    }

    private activeRequests(allianceId: string, now: Date, requestId?: string) {
        return this.db
            .select({
                colonyId: queueJobs.colonyId,
                buildingId: queueJobs.target,
                targetLevel: queueJobs.amount,
                endsAt: queueJobs.endsAt,
                help: sql<BuildHelp>`${queueJobs.buildHelp}`,
            })
            .from(allianceMemberships)
            .innerJoin(
                queueJobs,
                and(
                    eq(queueJobs.colonyId, allianceMemberships.colonyId),
                    sql`${queueJobs.buildHelp}->>'requesterMembershipId' = ${allianceMemberships.id}::text`
                )
            )
            .where(
                and(
                    eq(allianceMemberships.allianceId, allianceId),
                    isNull(allianceMemberships.leftAt),
                    eq(queueJobs.kind, "build"),
                    gt(queueJobs.endsAt, now),
                    requestId === undefined
                        ? undefined
                        : sql`${queueJobs.buildHelp}->>'requestId' = ${requestId}`
                )
            );
    }
}
