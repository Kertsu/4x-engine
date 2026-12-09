import {
    AllianceErrors,
    type Alliance,
    type AllianceMember,
    type AllianceRepository,
    type JoinRequest,
    type Membership,
} from "@4x-engine/core";
import { and, asc, eq, inArray, isNull, lt, notInArray } from "drizzle-orm";

import type { Executor } from "../config/database.js";
import { uniqueViolation } from "../error/postgres-errors.js";
import * as schema from "../schema.js";

type AllianceRow = typeof schema.alliances.$inferSelect;

/**
 * Alliances, with members as the open rows of alliance_memberships. A membership row is never
 * deleted when a colony leaves: its `left_at` is set, so replays can ask who was allied when.
 */
export class PgAllianceRepository implements AllianceRepository {
    constructor(private readonly db: Executor) {}

    async insert(alliance: Alliance): Promise<void> {
        const { members, ...row } = alliance;

        await this.db.insert(schema.alliances).values(row);
        await this.startStints(alliance.id, members);
        await this.saveRanks(alliance);
    }

    async findById(id: string): Promise<Alliance | null> {
        const [row] = await this.db
            .select()
            .from(schema.alliances)
            .where(eq(schema.alliances.id, id));

        return this.withMembers(row);
    }

    async findByIdForUpdate(id: string): Promise<Alliance | null> {
        const [row] = await this.db
            .select()
            .from(schema.alliances)
            .where(eq(schema.alliances.id, id))
            .for("update");

        return this.withMembers(row);
    }

    async allianceOf(colonyId: string): Promise<string | null> {
        const memberships = schema.allianceMemberships;
        const [row] = await this.db
            .select({ allianceId: memberships.allianceId })
            .from(memberships)
            .where(and(eq(memberships.colonyId, colonyId), isNull(memberships.leftAt)));

        return row?.allianceId ?? null;
    }

    async update(alliance: Alliance, at: Date): Promise<void> {
        const memberships = schema.allianceMemberships;
        const openStints = await this.db
            .select({ colonyId: memberships.colonyId })
            .from(memberships)
            .where(and(eq(memberships.allianceId, alliance.id), isNull(memberships.leftAt)));

        await this.db
            .update(schema.alliances)
            .set({ leaderColonyId: alliance.leaderColonyId, description: alliance.description })
            .where(eq(schema.alliances.id, alliance.id));

        const memberIds = alliance.members.map((member) => member.colonyId);
        await this.endStints(alliance.id, at, memberIds);

        const formerMemberIds = new Set(openStints.map((stint) => stint.colonyId));
        await this.startStints(
            alliance.id,
            alliance.members.filter((member) => !formerMemberIds.has(member.colonyId))
        );
        await this.saveRanks(alliance);
    }

    async remove(id: string, at: Date): Promise<void> {
        await this.endStints(id, at);
        await this.db
            .delete(schema.allianceJoinRequests)
            .where(eq(schema.allianceJoinRequests.allianceId, id));
        await this.db
            .delete(schema.allianceMemberRanks)
            .where(eq(schema.allianceMemberRanks.allianceId, id));
        await this.db.delete(schema.alliances).where(eq(schema.alliances.id, id));
    }

    async saveRequest(request: JoinRequest): Promise<void> {
        const { allianceId, requestedAt } = request;

        await this.db.insert(schema.allianceJoinRequests).values(request).onConflictDoUpdate({
            target: schema.allianceJoinRequests.colonyId,
            set: { allianceId, requestedAt },
        });
    }

    async findRequest(colonyId: string): Promise<JoinRequest | null> {
        const [row] = await this.db
            .select()
            .from(schema.allianceJoinRequests)
            .where(eq(schema.allianceJoinRequests.colonyId, colonyId));

        return row ?? null;
    }

    requestsTo(allianceId: string): Promise<JoinRequest[]> {
        const requests = schema.allianceJoinRequests;

        return this.db
            .select()
            .from(requests)
            .where(eq(requests.allianceId, allianceId))
            .orderBy(asc(requests.requestedAt), asc(requests.colonyId));
    }

    async deleteRequest(colonyId: string): Promise<boolean> {
        const requests = schema.allianceJoinRequests;
        const removed = await this.db
            .delete(requests)
            .where(eq(requests.colonyId, colonyId))
            .returning({ colonyId: requests.colonyId });

        return removed.length > 0;
    }

    async memberships(colonyIds: string[]): Promise<Membership[]> {
        if (colonyIds.length === 0) {
            return [];
        }

        const memberships = schema.allianceMemberships;
        return this.db
            .select({
                colonyId: memberships.colonyId,
                allianceId: memberships.allianceId,
                joinedAt: memberships.joinedAt,
                leftAt: memberships.leftAt,
            })
            .from(memberships)
            .where(inArray(memberships.colonyId, colonyIds));
    }

    async pruneMemberships(before: Date): Promise<number> {
        const memberships = schema.allianceMemberships;
        const removed = await this.db
            .delete(memberships)
            .where(lt(memberships.leftAt, before))
            .returning({ id: memberships.id });

        return removed.length;
    }

    private async withMembers(row: AllianceRow | undefined): Promise<Alliance | null> {
        if (!row) {
            return null;
        }

        const memberships = schema.allianceMemberships;
        const ranks = schema.allianceMemberRanks;
        const members = await this.db
            .select({
                colonyId: memberships.colonyId,
                joinedAt: memberships.joinedAt,
                rankId: ranks.rankId,
                titleId: ranks.titleId,
            })
            .from(memberships)
            .leftJoin(
                ranks,
                and(eq(ranks.colonyId, memberships.colonyId), eq(ranks.allianceId, row.id))
            )
            .where(and(eq(memberships.allianceId, row.id), isNull(memberships.leftAt)))
            .orderBy(asc(memberships.joinedAt), asc(memberships.id));

        return { ...row, members };
    }

    /** Replaces the alliance's rank rows with its members' ranks and titles. */
    private async saveRanks(alliance: Alliance) {
        const ranks = schema.allianceMemberRanks;
        const ranked = alliance.members.filter(
            (member) => member.rankId !== null || member.titleId !== null
        );

        await this.db.delete(ranks).where(eq(ranks.allianceId, alliance.id));
        if (ranked.length > 0) {
            await this.db.insert(ranks).values(
                ranked.map(({ colonyId, rankId, titleId }) => ({
                    colonyId,
                    allianceId: alliance.id,
                    rankId,
                    titleId,
                }))
            );
        }
    }

    /**
     * Starts a stint for each member and deletes their requests: a member asks no alliance to
     * join.
     *
     * Throws `ALREADY_IN_ALLIANCE` when a member already has an open stint, which breaks the
     * unique index on open stints.
     */
    private async startStints(allianceId: string, members: AllianceMember[]) {
        if (members.length === 0) {
            return;
        }

        try {
            await this.db
                .insert(schema.allianceMemberships)
                .values(
                    members.map(({ colonyId, joinedAt }) => ({ colonyId, joinedAt, allianceId }))
                );
        } catch (error) {
            if (uniqueViolation(error) !== null) {
                throw AllianceErrors.ALREADY_IN_ALLIANCE();
            }
            throw error;
        }

        const requests = schema.allianceJoinRequests;
        await this.db.delete(requests).where(
            inArray(
                requests.colonyId,
                members.map((member) => member.colonyId)
            )
        );
    }

    /** Ends the alliance's open stints at `at`, except those of the colonies in `keepColonyIds`. */
    private async endStints(allianceId: string, at: Date, keepColonyIds: string[] = []) {
        const memberships = schema.allianceMemberships;

        await this.db
            .update(memberships)
            .set({ leftAt: at })
            .where(
                and(
                    eq(memberships.allianceId, allianceId),
                    isNull(memberships.leftAt),
                    keepColonyIds.length > 0
                        ? notInArray(memberships.colonyId, keepColonyIds)
                        : undefined
                )
            );
    }
}
