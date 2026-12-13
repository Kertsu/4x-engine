import type {
    AllianceAnnouncement,
    AllianceAnnouncementQuery,
    AllianceAnnouncementRepository,
} from "@4x-engine/core";
import { and, desc, eq, isNull, lt, notInArray, or } from "drizzle-orm";

import type { Executor } from "../config/database.js";
import { allianceAnnouncements, allianceMemberships } from "../schema.js";

const newestFirst = [desc(allianceAnnouncements.postedAt), desc(allianceAnnouncements.id)];

export class PgAllianceAnnouncementRepository implements AllianceAnnouncementRepository {
    constructor(private readonly db: Executor) {}

    async listForMember(
        colonyId: string,
        { limit, after }: AllianceAnnouncementQuery
    ): Promise<Array<AllianceAnnouncement> | null> {
        const rows = await this.db
            .select({ announcement: allianceAnnouncements })
            .from(allianceMemberships)
            .leftJoin(
                allianceAnnouncements,
                and(
                    eq(allianceAnnouncements.allianceId, allianceMemberships.allianceId),
                    after &&
                        or(
                            lt(allianceAnnouncements.postedAt, after.postedAt),
                            and(
                                eq(allianceAnnouncements.postedAt, after.postedAt),
                                lt(allianceAnnouncements.id, after.id)
                            )
                        )
                )
            )
            .where(
                and(eq(allianceMemberships.colonyId, colonyId), isNull(allianceMemberships.leftAt))
            )
            .orderBy(...newestFirst)
            .limit(limit);

        return rows.length
            ? rows.flatMap(({ announcement }) => (announcement ? [announcement] : []))
            : null;
    }

    async findLatestPostedAt(allianceId: string): Promise<Date | null> {
        const [latest] = await this.db
            .select({ postedAt: allianceAnnouncements.postedAt })
            .from(allianceAnnouncements)
            .where(eq(allianceAnnouncements.allianceId, allianceId))
            .orderBy(...newestFirst)
            .limit(1);

        return latest?.postedAt ?? null;
    }

    async insert(announcement: AllianceAnnouncement): Promise<void> {
        await this.db.insert(allianceAnnouncements).values(announcement);
    }

    async keepLatest(allianceId: string, keep: number): Promise<void> {
        const inAlliance = eq(allianceAnnouncements.allianceId, allianceId);
        const retained = this.db
            .select({ id: allianceAnnouncements.id })
            .from(allianceAnnouncements)
            .where(inAlliance)
            .orderBy(...newestFirst)
            .limit(keep);

        await this.db
            .delete(allianceAnnouncements)
            .where(and(inAlliance, notInArray(allianceAnnouncements.id, retained)));
    }
}
