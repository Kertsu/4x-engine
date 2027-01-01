import {
    AllianceErrors,
    latestDate,
    type Alliance,
    type AllianceMember,
    type AllianceRepository,
    type AllianceRewardClaims,
    type AllianceRoleStint,
    type AllianceRoster,
    type CurrentAlliance,
    type CurrentMembership,
    type DroppedByJoin,
    type JoinRequest,
    type Membership,
    type ProfileMoment,
} from "@4x-engine/core";
import {
    and,
    asc,
    count,
    eq,
    exists,
    gt,
    gte,
    inArray,
    isNull,
    lt,
    lte,
    ne,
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
type RoleSeat = Pick<RoleStintRow, "baseId" | "kind" | "roleId">;
/** What a change of seats has to know of a stint: an open one, or one that ends after it. */
type SeatStint = RoleSeat & Pick<RoleStintRow, "id" | "allianceId" | "startedAt" | "endedAt">;

/**
 * Alliances, with members as the open rows of alliance_memberships. A membership row is never
 * deleted when a base leaves: its `left_at` is set, so an arrival can ask who was allied at its
 * time.
 */
export class PgAllianceRepository implements AllianceRepository {
    constructor(private readonly db: Executor) {}

    async insert(alliance: Alliance): Promise<DroppedByJoin> {
        const { members, requirements, ...row } = alliance;

        await this.db
            .insert(schema.alliances)
            .values({ ...row, ...requirements })
            .catch(rethrowIdentityConflict);
        const dropped = await this.startStints(alliance.id, members);
        await this.saveMemberCount(alliance.id);
        await this.saveRoles(alliance, alliance.createdAt, []);

        return dropped;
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

    async allianceOf(baseId: string): Promise<string | null> {
        return (await this.currentMembershipOf(baseId))?.allianceId ?? null;
    }

    async tagsAt(
        moments: Array<ProfileMoment>
    ): Promise<Array<ProfileMoment & { tag: string | null }>> {
        if (moments.length === 0) {
            return [];
        }

        // A stint covers (joinedAt, leftAt], and a kept tag was in effect through its replacedAt.
        const { rows } = await this.db.execute<{
            baseId: string;
            /** node-postgres parses timestamptz into a Date. */
            at: Date;
            tag: string | null;
        }>(sql`
            select moments."baseId", moments.at,
                case when previous.replaced_at is not null then previous.tag else alliances.tag end as tag
            from jsonb_to_recordset(${JSON.stringify(moments)}::jsonb) as moments("baseId" uuid, at timestamptz)
            left join lateral (
                select alliance_id from alliance_memberships
                where base_id = moments."baseId" and joined_at < moments.at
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

        return rows.map(({ baseId, at, tag }) => ({ baseId, at: new Date(at), tag }));
    }

    async currentTag(baseId: string): Promise<string | null> {
        return (await this.currentTags([baseId])).get(baseId) ?? null;
    }

    async currentTags(baseIds: ReadonlyArray<string>): Promise<Map<string, string>> {
        const { allianceMemberships: memberships, alliances } = schema;
        const rows = await this.db
            .select({ baseId: memberships.baseId, tag: alliances.tag })
            .from(memberships)
            .innerJoin(alliances, eq(alliances.id, memberships.allianceId))
            .where(and(inArray(memberships.baseId, [...baseIds]), isNull(memberships.leftAt)));

        return new Map(rows.flatMap(({ baseId, tag }) => (tag === null ? [] : [[baseId, tag]])));
    }

    async rosterOf(allianceId: string): Promise<AllianceRoster | null> {
        const { alliances, allianceMemberships: memberships } = schema;
        // One statement, so the members and the counts are of the same moment.
        const rows = await this.db
            .select({
                membershipVersion: alliances.membershipVersion,
                ralliesStarted: alliances.ralliesStarted,
                baseId: memberships.baseId,
            })
            .from(alliances)
            .leftJoin(
                memberships,
                and(eq(memberships.allianceId, alliances.id), isNull(memberships.leftAt))
            )
            .where(eq(alliances.id, allianceId));
        if (rows.length === 0) {
            return null;
        }

        return {
            membershipVersion: rows[0].membershipVersion,
            ralliesStarted: rows[0].ralliesStarted,
            baseIds: rows.flatMap(({ baseId }) => (baseId ? [baseId] : [])),
        };
    }

    async currentAlliances(baseIds: ReadonlyArray<string>): Promise<Array<CurrentAlliance>> {
        if (baseIds.length === 0) {
            return [];
        }

        const { alliances, allianceMemberships: memberships } = schema;
        return this.db
            .select({
                baseId: memberships.baseId,
                allianceId: memberships.allianceId,
                membershipVersion: alliances.membershipVersion,
                ralliesStarted: alliances.ralliesStarted,
            })
            .from(memberships)
            .innerJoin(alliances, eq(alliances.id, memberships.allianceId))
            .where(
                and(
                    // One parameter however many: a list of them has a limit.
                    sql`${memberships.baseId} = any(${sql.param([...baseIds])}::uuid[])`,
                    isNull(memberships.leftAt)
                )
            );
    }

    async lockCurrentMembership(baseId: string): Promise<CurrentMembership | null> {
        const initial = await this.currentMembershipOf(baseId);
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

        const current = await this.currentMembershipOf(baseId);
        return current?.allianceId === locked.id ? current : null;
    }

    private async currentMembershipOf(baseId: string): Promise<CurrentMembership | null> {
        const memberships = schema.allianceMemberships;
        const [row] = await this.db
            .select({ id: memberships.id, allianceId: memberships.allianceId })
            .from(memberships)
            .where(and(eq(memberships.baseId, baseId), isNull(memberships.leftAt)));

        return row ?? null;
    }

    async update(alliance: Alliance, at: Date): Promise<DroppedByJoin> {
        const memberships = schema.allianceMemberships;
        const openStints = await this.db
            .select({ baseId: memberships.baseId })
            .from(memberships)
            .where(and(eq(memberships.allianceId, alliance.id), isNull(memberships.leftAt)));

        await this.keepTagThrough(alliance.id, at, alliance.tag);
        await this.db
            .update(schema.alliances)
            .set({
                name: alliance.name,
                tag: alliance.tag,
                identityChangedAt: alliance.identityChangedAt,
                leaderBaseId: alliance.leaderBaseId,
                description: alliance.description,
                joinPolicy: alliance.joinPolicy,
                minPower: alliance.requirements.minPower,
            })
            .where(eq(schema.alliances.id, alliance.id))
            .catch(rethrowIdentityConflict);

        const memberIds = alliance.members.map((member) => member.baseId);
        await this.endStints(alliance.id, at, memberIds);

        const formerMemberIds = new Set(openStints.map((stint) => stint.baseId));
        const dropped = await this.startStints(
            alliance.id,
            alliance.members.filter((member) => !formerMemberIds.has(member.baseId))
        );
        await this.saveMemberCount(alliance.id);
        await this.saveRoles(alliance, at, await this.seatStints(alliance, at));

        return dropped;
    }

    async remove(id: string, at: Date): Promise<Array<string>> {
        await this.keepTagThrough(id, at);
        await this.endStints(id, at);
        const requesterIds = await this.deleteRequestsTo(id);
        const roles = schema.allianceRoleStints;
        await this.db
            .update(roles)
            // As in saveRoles: a seat that a server ahead gave may begin later than the disband.
            .set({ endedAt: sql`greatest(${at.toISOString()}::timestamptz, ${roles.startedAt})` })
            .where(and(eq(roles.allianceId, id), isNull(roles.endedAt)));
        // Its announcements and invites go with it (on delete cascade).
        await this.db.delete(schema.alliances).where(eq(schema.alliances.id, id));

        return requesterIds;
    }

    async saveRequest(request: JoinRequest): Promise<string | null> {
        const { baseId, allianceId, requestedAt } = request;
        const requests = schema.allianceJoinRequests;

        // What a statement returns is read as it was before the statement.
        const replaced = sql<string | null>`(
            select old.alliance_id from alliance_join_requests old where old.base_id = ${baseId}
        )`;
        const [saved] = await this.db
            .insert(requests)
            .values(request)
            .onConflictDoUpdate({ target: requests.baseId, set: { allianceId, requestedAt } })
            .returning({ replaced });

        return saved.replaced;
    }

    async findRequest(baseId: string): Promise<JoinRequest | null> {
        const [row] = await this.db
            .select()
            .from(schema.allianceJoinRequests)
            .where(eq(schema.allianceJoinRequests.baseId, baseId));

        return row ?? null;
    }

    requestsTo(allianceId: string): Promise<Array<JoinRequest>> {
        const requests = schema.allianceJoinRequests;

        return this.db
            .select()
            .from(requests)
            .where(eq(requests.allianceId, allianceId))
            .orderBy(asc(requests.requestedAt), asc(requests.baseId));
    }

    async deleteRequest(baseId: string): Promise<string | null> {
        const requests = schema.allianceJoinRequests;
        const [removed] = await this.db
            .delete(requests)
            .where(eq(requests.baseId, baseId))
            .returning({ allianceId: requests.allianceId });

        return removed?.allianceId ?? null;
    }

    async deleteRequestsTo(allianceId: string): Promise<Array<string>> {
        // Waits for a base that is asking another alliance instead: its request isn't one of these
        // any more then, and Postgres checks that again before it deletes.
        const requests = schema.allianceJoinRequests;
        const removed = await this.db
            .delete(requests)
            .where(eq(requests.allianceId, allianceId))
            .returning({ baseId: requests.baseId });

        return removed.map(({ baseId }) => baseId);
    }

    async memberships(baseIds: Array<string>): Promise<Array<Membership>> {
        if (baseIds.length === 0) {
            return [];
        }

        const memberships = schema.allianceMemberships;
        return this.db
            .select({
                baseId: memberships.baseId,
                allianceId: memberships.allianceId,
                joinedAt: memberships.joinedAt,
                leftAt: memberships.leftAt,
            })
            .from(memberships)
            .where(inArray(memberships.baseId, baseIds));
    }

    membersAt(
        allianceIds: Array<string>,
        at: Date
    ): Promise<Array<{ baseId: string; allianceId: string }>> {
        if (allianceIds.length === 0) {
            return Promise.resolve([]);
        }

        // A stint covers (joinedAt, leftAt], as allianceAt reads it.
        const memberships = schema.allianceMemberships;
        return this.db
            .select({ baseId: memberships.baseId, allianceId: memberships.allianceId })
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
        const { allianceMemberships: memberships, bases } = schema;
        // A base last settled before its stint ended still settles through it: its facts
        // record the alliance, and its event deliveries pay that alliance's tiers.
        const settledPast = this.db
            .select({ id: bases.id })
            .from(bases)
            .where(
                and(eq(bases.id, memberships.baseId), gte(bases.resourcesAt, memberships.leftAt))
            );
        const removed = await this.db
            .delete(memberships)
            .where(and(lt(memberships.leftAt, before), exists(settledPast)))
            .returning({ id: memberships.id });

        return removed.length;
    }

    roleStints(baseId: string, cutoff: Date, forClaim?: true): Promise<Array<AllianceRoleStint>> {
        const roles = schema.allianceRoleStints;
        const query = this.db
            .select()
            .from(roles)
            .where(
                and(eq(roles.baseId, baseId), or(isNull(roles.endedAt), gt(roles.endedAt, cutoff)))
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
                baseId: memberships.baseId,
                joinedAt: memberships.joinedAt,
                rankId: ranks.roleId,
                titleId: titles.roleId,
            })
            .from(memberships)
            .leftJoin(
                ranks,
                and(
                    eq(ranks.baseId, memberships.baseId),
                    eq(ranks.allianceId, row.id),
                    eq(ranks.kind, "rank"),
                    isNull(ranks.endedAt)
                )
            )
            .leftJoin(
                titles,
                and(
                    eq(titles.baseId, memberships.baseId),
                    eq(titles.allianceId, row.id),
                    eq(titles.kind, "title"),
                    isNull(titles.endedAt)
                )
            )
            .where(and(eq(memberships.allianceId, row.id), isNull(memberships.leftAt)))
            .orderBy(asc(memberships.joinedAt), asc(memberships.id));

        // The two counts are for live updates, which read them on their own (see rosterOf).
        const {
            memberCount: _stored,
            membershipVersion: _version,
            ralliesStarted: _started,
            minPower,
            ...alliance
        } = row;
        return { ...alliance, requirements: { minPower }, members };
    }

    /**
     * Counts the alliance's open stints into its row. Every save of an alliance ends here, holding
     * its row, so the count can't miss a change made at the same time, and a wrong one, which a
     * server without the column leaves behind, is right again after the next save.
     */
    private async saveMemberCount(id: string) {
        const { allianceMemberships: memberships, alliances } = schema;
        const counted = this.db
            .select({ count: count() })
            .from(memberships)
            .where(and(eq(memberships.allianceId, id), isNull(memberships.leftAt)));

        await this.db
            .update(alliances)
            .set({ memberCount: sql`${counted}` })
            .where(and(eq(alliances.id, id), ne(alliances.memberCount, sql`${counted}`)));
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

    /**
     * Changes only the seats that moved, so one seat never restarts another's clock. `stints` is
     * what seatStints returned. All that ends and begins has one moment, `at` or a later one (see
     * seatChangeTime).
     */
    private async saveRoles(alliance: Alliance, at: Date, stints: ReadonlyArray<SeatStint>) {
        const roles = schema.allianceRoleStints;
        const desired: Array<RoleSeat> = [];
        for (const { baseId, rankId, titleId } of alliance.members) {
            if (rankId !== null) {
                desired.push({ baseId, kind: "rank", roleId: rankId });
            }
            if (titleId !== null) {
                desired.push({ baseId, kind: "title", roleId: titleId });
            }
        }

        const seatKey = ({ baseId, kind, roleId }: RoleSeat) => `${baseId}:${kind}:${roleId}`;
        const active = stints.filter(({ endedAt }) => endedAt === null);
        const desiredKeys = new Set(desired.map(seatKey));
        const activeKeys = new Set(active.map(seatKey));
        const ended = active.filter((stint) => !desiredKeys.has(seatKey(stint)));
        const started = desired.filter((seat) => !activeKeys.has(seatKey(seat)));
        const changedAt = seatChangeTime(at, alliance, { ended, started }, stints);

        if (ended.length > 0) {
            await this.db
                .update(roles)
                .set({ endedAt: changedAt })
                .where(
                    inArray(
                        roles.id,
                        ended.map((stint) => stint.id)
                    )
                );
        }
        if (started.length > 0) {
            await this.db.insert(roles).values(
                started.map((seat) => ({
                    ...seat,
                    allianceId: alliance.id,
                    startedAt: changedAt,
                }))
            );
        }
    }

    /**
     * The alliance's open role stints, and those that end after `at`, of the alliance and of its
     * members, also in an alliance they left: only a server whose clock is ahead leaves such ones.
     */
    private seatStints({ id, members }: Alliance, at: Date): Promise<Array<SeatStint>> {
        const roles = schema.allianceRoleStints;
        const memberIds = members.map((member) => member.baseId);

        return this.db
            .select({
                id: roles.id,
                allianceId: roles.allianceId,
                baseId: roles.baseId,
                kind: roles.kind,
                roleId: roles.roleId,
                startedAt: roles.startedAt,
                endedAt: roles.endedAt,
            })
            .from(roles)
            .where(
                or(
                    and(eq(roles.allianceId, id), isNull(roles.endedAt)),
                    and(
                        gt(roles.endedAt, at),
                        or(eq(roles.allianceId, id), inArray(roles.baseId, memberIds))
                    )
                )
            );
    }

    /** Uses the same lock order as roleStints when an alliance is about to change seats. */
    private activeRoleStints(allianceId: string) {
        const roles = schema.allianceRoleStints;
        return this.db
            .select({ id: roles.id })
            .from(roles)
            .where(and(eq(roles.allianceId, allianceId), isNull(roles.endedAt)))
            .orderBy(asc(roles.id));
    }

    /**
     * Starts a stint for each member and deletes their requests and the invites they have: a
     * member can't join another alliance.
     *
     * Throws `ALREADY_IN_ALLIANCE` when a member already has an open stint, which breaks the
     * unique index on open stints.
     */
    private async startStints(
        allianceId: string,
        members: Array<AllianceMember>
    ): Promise<DroppedByJoin> {
        if (members.length === 0) {
            return { droppedRequestTo: null, droppedInvitesOf: [] };
        }

        try {
            await this.db
                .insert(schema.allianceMemberships)
                .values(members.map(({ baseId, joinedAt }) => ({ baseId, joinedAt, allianceId })));
        } catch (error) {
            if (uniqueViolation(error) !== null) {
                throw AllianceErrors.ALREADY_IN_ALLIANCE();
            }
            throw error;
        }

        const { allianceJoinRequests: requests, allianceInvites: invites } = schema;
        const memberIds = members.map((member) => member.baseId);
        const [request] = await this.db
            .delete(requests)
            .where(inArray(requests.baseId, memberIds))
            .returning({ allianceId: requests.allianceId });
        const invitedBy = await this.db
            .delete(invites)
            .where(inArray(invites.baseId, memberIds))
            .returning({ allianceId: invites.allianceId });

        return {
            droppedRequestTo: request?.allianceId ?? null,
            droppedInvitesOf: invitedBy.map((invite) => invite.allianceId),
        };
    }

    /** Ends the alliance's open stints at `at`, except those of the bases in `keepBaseIds`. */
    private async endStints(allianceId: string, at: Date, keepBaseIds: Array<string> = []) {
        const memberships = schema.allianceMemberships;

        await this.db
            .update(memberships)
            .set({ leftAt: at })
            .where(
                and(
                    eq(memberships.allianceId, allianceId),
                    isNull(memberships.leftAt),
                    keepBaseIds.length > 0 ? notInArray(memberships.baseId, keepBaseIds) : undefined
                )
            );
    }
}

/**
 * When a change of seats made at `at` counts from: not before a seat that ends began, nor before a
 * base that gets one joined, had its last one of that kind, or before the holder before it lost the
 * seat. A server whose clock is ahead may have dated each of those later than `at`.
 */
function seatChangeTime(
    at: Date,
    { id, members }: Alliance,
    { ended, started }: { ended: ReadonlyArray<SeatStint>; started: ReadonlyArray<RoleSeat> },
    stints: ReadonlyArray<SeatStint>
): Date {
    const startingIds = new Set(started.map(({ baseId }) => baseId));
    const joins = members.filter(({ baseId }) => startingIds.has(baseId));
    const isBefore = (stint: SeatStint) =>
        started.some(
            ({ baseId, kind, roleId }) =>
                stint.kind === kind &&
                (stint.baseId === baseId || (stint.allianceId === id && stint.roleId === roleId))
        );

    return latestDate(
        at,
        ...ended.map(({ startedAt }) => startedAt),
        ...joins.map(({ joinedAt }) => joinedAt),
        ...stints.flatMap((stint) => (stint.endedAt && isBefore(stint) ? [stint.endedAt] : []))
    );
}
