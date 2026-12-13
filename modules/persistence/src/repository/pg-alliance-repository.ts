import {
    AllianceErrors,
    type Alliance,
    type AllianceMember,
    type AllianceRepository,
    type AllianceRewardClaims,
    type AllianceRoleStint,
    type CurrentMembership,
    type JoinRequest,
    type Membership,
    type ProfileMoment,
} from "@4x-engine/core";
import {
    and,
    asc,
    eq,
    exists,
    gt,
    gte,
    inArray,
    isNull,
    lt,
    lte,
    notInArray,
    or,
    sql,
} from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";

import type { Executor } from "../config/database.js";
import { uniqueViolation } from "../error/postgres-errors.js";
import * as schema from "../schema.js";

type AllianceRow = typeof schema.alliances.$inferSelect;

/** Turns a clash on the alliance's name or tag into NAME_TAKEN or TAG_TAKEN. */
function rethrowIdentityConflict(error: unknown): never {
    const constraint = uniqueViolation(error);
    if (constraint === schema.ALLIANCE_NAME_INDEX) {
        throw AllianceErrors.NAME_TAKEN();
    }
    if (constraint === schema.ALLIANCE_TAG_INDEX) {
        throw AllianceErrors.TAG_TAKEN();
    }
    throw error;
}
type RoleStintRow = typeof schema.allianceRoleStints.$inferSelect;
type RoleSeat = Pick<RoleStintRow, "colonyId" | "kind" | "roleId">;

/**
 * Alliances, with members as the open rows of alliance_memberships. A membership row is never
 * deleted when a colony leaves: its `left_at` is set, so replays can ask who was allied when.
 */
export class PgAllianceRepository implements AllianceRepository {
    constructor(private readonly db: Executor) {}

    async insert(alliance: Alliance): Promise<void> {
        const { members, ...row } = alliance;

        await this.db.insert(schema.alliances).values(row).catch(rethrowIdentityConflict);
        await this.startStints(alliance.id, members);
        await this.saveRoles(alliance, alliance.createdAt, []);
    }

    async findById(id: string): Promise<Alliance | null> {
        const [row] = await this.db
            .select()
            .from(schema.alliances)
            .where(eq(schema.alliances.id, id));

        return this.withMembers(row);
    }

    async findByIdForUpdate(id: string): Promise<Alliance | null> {
        const [row] = await this.lockedRow(id);
        if (row) {
            await this.activeRoleStints(id).for("update");
        }

        return this.withMembers(row);
    }

    async lockById(id: string): Promise<boolean> {
        const [row] = await this.lockedRow(id);
        return row !== undefined;
    }

    private lockedRow(id: string) {
        return this.db
            .select()
            .from(schema.alliances)
            .where(eq(schema.alliances.id, id))
            .for("update");
    }

    async allianceOf(colonyId: string): Promise<string | null> {
        return (await this.currentMembershipOf(colonyId))?.allianceId ?? null;
    }

    async tagsAt(
        moments: Array<ProfileMoment>
    ): Promise<Array<ProfileMoment & { tag: string | null }>> {
        if (moments.length === 0) {
            return [];
        }

        // A stint covers (joinedAt, leftAt], and a kept tag was in effect through its replacedAt.
        const { rows } = await this.db.execute<{
            colonyId: string;
            /** node-postgres parses timestamptz into a Date. */
            at: Date;
            tag: string | null;
        }>(sql`
            select moments."colonyId", moments.at,
                case when previous.replaced_at is not null then previous.tag else alliances.tag end as tag
            from jsonb_to_recordset(${JSON.stringify(moments)}::jsonb) as moments("colonyId" uuid, at timestamptz)
            left join lateral (
                select alliance_id from alliance_memberships
                where colony_id = moments."colonyId" and joined_at < moments.at
                    and (left_at is null or left_at >= moments.at)
                limit 1
            ) stint on true
            left join lateral (
                select tag, replaced_at from alliance_tag_history
                where alliance_id = stint.alliance_id and replaced_at >= moments.at
                order by replaced_at
                limit 1
            ) previous on true
            left join alliances on alliances.id = stint.alliance_id
        `);

        return rows.map(({ colonyId, at, tag }) => ({ colonyId, at: new Date(at), tag }));
    }

    async currentTag(colonyId: string): Promise<string | null> {
        const { allianceMemberships: memberships, alliances } = schema;
        const [row] = await this.db
            .select({ tag: alliances.tag })
            .from(memberships)
            .innerJoin(alliances, eq(alliances.id, memberships.allianceId))
            .where(and(eq(memberships.colonyId, colonyId), isNull(memberships.leftAt)));

        return row?.tag ?? null;
    }

    async lockCurrentMembership(colonyId: string): Promise<CurrentMembership | null> {
        const initial = await this.currentMembershipOf(colonyId);
        if (!initial) {
            return null;
        }
        const alliances = schema.alliances;
        const [locked] = await this.db
            .select({ id: alliances.id })
            .from(alliances)
            .where(eq(alliances.id, initial.allianceId))
            .for("share");
        if (!locked) {
            return null;
        }

        const current = await this.currentMembershipOf(colonyId);
        return current?.allianceId === locked.id ? current : null;
    }

    private async currentMembershipOf(colonyId: string): Promise<CurrentMembership | null> {
        const memberships = schema.allianceMemberships;
        const [row] = await this.db
            .select({ id: memberships.id, allianceId: memberships.allianceId })
            .from(memberships)
            .where(and(eq(memberships.colonyId, colonyId), isNull(memberships.leftAt)));

        return row ?? null;
    }

    async update(alliance: Alliance, at: Date): Promise<void> {
        const memberships = schema.allianceMemberships;
        const openStints = await this.db
            .select({ colonyId: memberships.colonyId })
            .from(memberships)
            .where(and(eq(memberships.allianceId, alliance.id), isNull(memberships.leftAt)));

        await this.keepTagThrough(alliance.id, at, alliance.tag);
        await this.db
            .update(schema.alliances)
            .set({
                name: alliance.name,
                tag: alliance.tag,
                identityChangedAt: alliance.identityChangedAt,
                leaderColonyId: alliance.leaderColonyId,
                description: alliance.description,
            })
            .where(eq(schema.alliances.id, alliance.id))
            .catch(rethrowIdentityConflict);

        const memberIds = alliance.members.map((member) => member.colonyId);
        await this.endStints(alliance.id, at, memberIds);

        const formerMemberIds = new Set(openStints.map((stint) => stint.colonyId));
        await this.startStints(
            alliance.id,
            alliance.members.filter((member) => !formerMemberIds.has(member.colonyId))
        );
        await this.saveRoles(alliance, at, await this.activeRoleStints(alliance.id));
    }

    async remove(id: string, at: Date): Promise<void> {
        await this.keepTagThrough(id, at);
        await this.endStints(id, at);
        await this.db
            .delete(schema.allianceJoinRequests)
            .where(eq(schema.allianceJoinRequests.allianceId, id));
        const roles = schema.allianceRoleStints;
        await this.db
            .update(roles)
            .set({ endedAt: at })
            .where(and(eq(roles.allianceId, id), isNull(roles.endedAt)));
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

    requestsTo(allianceId: string): Promise<Array<JoinRequest>> {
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

    async memberships(colonyIds: Array<string>): Promise<Array<Membership>> {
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

    membersAt(
        allianceIds: Array<string>,
        at: Date
    ): Promise<Array<{ colonyId: string; allianceId: string }>> {
        if (allianceIds.length === 0) {
            return Promise.resolve([]);
        }

        // A stint covers (joinedAt, leftAt], as allianceAt reads it.
        const memberships = schema.allianceMemberships;
        return this.db
            .select({ colonyId: memberships.colonyId, allianceId: memberships.allianceId })
            .from(memberships)
            .where(
                and(
                    inArray(memberships.allianceId, allianceIds),
                    lt(memberships.joinedAt, at),
                    or(isNull(memberships.leftAt), gte(memberships.leftAt, at))
                )
            );
    }

    async pruneMemberships(before: Date): Promise<number> {
        const { allianceMemberships: memberships, colonies } = schema;
        // A colony last settled before its stint ended still settles through it: its facts
        // record the alliance, and its event deliveries pay that alliance's tiers.
        const settledPast = this.db
            .select({ id: colonies.id })
            .from(colonies)
            .where(
                and(
                    eq(colonies.id, memberships.colonyId),
                    gte(colonies.resourcesAt, memberships.leftAt)
                )
            );
        const removed = await this.db
            .delete(memberships)
            .where(and(lt(memberships.leftAt, before), exists(settledPast)))
            .returning({ id: memberships.id });

        return removed.length;
    }

    roleStints(colonyId: string, cutoff: Date, forClaim?: true): Promise<Array<AllianceRoleStint>> {
        const roles = schema.allianceRoleStints;
        const query = this.db
            .select()
            .from(roles)
            .where(
                and(
                    eq(roles.colonyId, colonyId),
                    or(isNull(roles.endedAt), gt(roles.endedAt, cutoff))
                )
            )
            .orderBy(asc(roles.id));

        return forClaim ? query.for("update") : query;
    }

    async saveRewardClaims(stintId: string, claims: AllianceRewardClaims): Promise<void> {
        const roles = schema.allianceRoleStints;
        await this.db.update(roles).set({ claims }).where(eq(roles.id, stintId));
    }

    async pruneRoleStints(cutoff: Date): Promise<number> {
        const roles = schema.allianceRoleStints;
        const removed = await this.db
            .delete(roles)
            .where(lte(roles.endedAt, cutoff))
            .returning({ id: roles.id });

        return removed.length;
    }

    private async withMembers(row: AllianceRow | undefined): Promise<Alliance | null> {
        if (!row) {
            return null;
        }

        const memberships = schema.allianceMemberships;
        const ranks = alias(schema.allianceRoleStints, "ranks");
        const titles = alias(schema.allianceRoleStints, "titles");
        const members = await this.db
            .select({
                colonyId: memberships.colonyId,
                joinedAt: memberships.joinedAt,
                rankId: ranks.roleId,
                titleId: titles.roleId,
            })
            .from(memberships)
            .leftJoin(
                ranks,
                and(
                    eq(ranks.colonyId, memberships.colonyId),
                    eq(ranks.allianceId, row.id),
                    eq(ranks.kind, "rank"),
                    isNull(ranks.endedAt)
                )
            )
            .leftJoin(
                titles,
                and(
                    eq(titles.colonyId, memberships.colonyId),
                    eq(titles.allianceId, row.id),
                    eq(titles.kind, "title"),
                    isNull(titles.endedAt)
                )
            )
            .where(and(eq(memberships.allianceId, row.id), isNull(memberships.leftAt)))
            .orderBy(asc(memberships.joinedAt), asc(memberships.id));

        return { ...row, members };
    }

    /**
     * Keeps the alliance's stored tag through `at` when it is about to change to `nextTag` (or the
     * alliance to go: undefined). Ties keep the first, the tag in effect before that moment.
     */
    private async keepTagThrough(id: string, at: Date, nextTag?: string | null) {
        const [row] = await this.db
            .select({ tag: schema.alliances.tag })
            .from(schema.alliances)
            .where(eq(schema.alliances.id, id));
        // Without a kept row, a past moment reads the stored tag, or none once the alliance is gone.
        if (!row || row.tag === (nextTag ?? null)) {
            return;
        }

        await this.db
            .insert(schema.allianceTagHistory)
            .values({ allianceId: id, replacedAt: at, tag: row.tag })
            .onConflictDoNothing();
    }

    /** Changes only the seats that moved, so one seat never restarts another's clock. */
    private async saveRoles(
        alliance: Alliance,
        at: Date,
        active: Array<RoleSeat & { id: string }>
    ) {
        const roles = schema.allianceRoleStints;
        const desired: Array<RoleSeat> = [];
        for (const { colonyId, rankId, titleId } of alliance.members) {
            if (rankId !== null) {
                desired.push({ colonyId, kind: "rank", roleId: rankId });
            }
            if (titleId !== null) {
                desired.push({ colonyId, kind: "title", roleId: titleId });
            }
        }

        const seatKey = ({ colonyId, kind, roleId }: RoleSeat) => `${colonyId}:${kind}:${roleId}`;
        const desiredKeys = new Set(desired.map(seatKey));
        const activeKeys = new Set(active.map(seatKey));
        const ended = active.filter((stint) => !desiredKeys.has(seatKey(stint)));
        const started = desired.filter((seat) => !activeKeys.has(seatKey(seat)));

        if (ended.length > 0) {
            await this.db
                .update(roles)
                .set({ endedAt: at })
                .where(
                    inArray(
                        roles.id,
                        ended.map((stint) => stint.id)
                    )
                );
        }
        if (started.length > 0) {
            await this.db
                .insert(roles)
                .values(
                    started.map((seat) => ({ ...seat, allianceId: alliance.id, startedAt: at }))
                );
        }
    }

    /** Uses the same lock order as roleStints when an alliance is about to change seats. */
    private activeRoleStints(allianceId: string) {
        const roles = schema.allianceRoleStints;
        return this.db
            .select({
                id: roles.id,
                colonyId: roles.colonyId,
                kind: roles.kind,
                roleId: roles.roleId,
            })
            .from(roles)
            .where(and(eq(roles.allianceId, allianceId), isNull(roles.endedAt)))
            .orderBy(asc(roles.id));
    }

    /**
     * Starts a stint for each member and deletes their requests: a member asks no alliance to
     * join.
     *
     * Throws `ALREADY_IN_ALLIANCE` when a member already has an open stint, which breaks the
     * unique index on open stints.
     */
    private async startStints(allianceId: string, members: Array<AllianceMember>) {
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
    private async endStints(allianceId: string, at: Date, keepColonyIds: Array<string> = []) {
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
