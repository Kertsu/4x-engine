import {
    ColonyErrors,
    CommonErrors,
    ProfileErrors,
    type ArrivalTarget,
    type Colony,
    type ColonyPosition,
    type ColonyRepository,
    type ColonySaveOptions,
    type ProfileIdentity,
    type ProfileMoment,
    scheduleIdOf,
    type EventProgress,
    type QuestProgress,
} from "@4x-engine/core";
import {
    and,
    asc,
    eq,
    exists,
    gt,
    gte,
    inArray,
    isNotNull,
    isNull,
    lt,
    lte,
    min,
    not,
    or,
    sql,
} from "drizzle-orm";

import type { Executor } from "../config/database.js";
import { uniqueViolation } from "../error/postgres-errors.js";
import {
    fromAttackRow,
    fromColonyRow,
    fromJobRows,
    fromMarchRow,
    fromReportRow,
    toColonyRow,
    toJobRows,
    toMarchRow,
    toReportRow,
    type ColonyRow,
} from "../mapper/colony-mapper.js";
import {
    fromReinforcementRow,
    toStoredDefences,
    type ReinforcementRow,
} from "../mapper/reinforcement-mapper.js";
import * as schema from "../schema.js";
import { RetryColonyLocks } from "../unit-of-work/retry-colony-locks.js";
import { reinforcementsForColony } from "./pg-reinforcement-repository.js";
import {
    saveScoutResults,
    scoutAfterCheckpoint,
    scoutLockIds,
    scoutsInvolving,
} from "./pg-scout-repository.js";
import { transferAfterCheckpoint, transfersInvolving } from "./pg-transfer-repository.js";

/** Two colonies may not share a tile; see the colonies table. */
const POSITION_CONSTRAINT = "colonies_position_key";

const profileColumns = {
    name: schema.colonies.name,
    avatar: schema.colonies.avatar,
    frame: schema.colonies.frame,
    motto: schema.colonies.motto,
    unlocks: schema.colonies.unlocks,
    renamedAt: schema.colonies.renamedAt,
};

/**
 * Colonies and the parts stored in their own tables: marches, reports, queue jobs, and the
 * attacks on them. Marches, reports and jobs are few per colony, so they are rewritten as a set
 * on every save rather than diffed.
 */
/** Reached times by id, leaving out rows saved before they were kept. */
function reachedAtBy(entries: Array<[string, Date | null]>): Record<string, Date> {
    return Object.fromEntries(
        entries.flatMap(([id, reachedAt]) => (reachedAt === null ? [] : [[id, reachedAt]]))
    );
}

export class PgColonyRepository implements ColonyRepository {
    constructor(private readonly db: Executor) {}

    async insert(colony: Colony): Promise<void> {
        try {
            await this.db.insert(schema.colonies).values(toColonyRow(colony));
        } catch (error) {
            const constraint = uniqueViolation(error);

            if (constraint === POSITION_CONSTRAINT) {
                throw CommonErrors.CONFLICT("another colony took this tile; try again");
            }
            if (constraint === schema.COLONY_NAME_INDEX) {
                throw ProfileErrors.NAME_TAKEN();
            }
            if (constraint !== null) {
                throw ColonyErrors.COLONY_LIMIT_REACHED();
            }
            throw error;
        }

        await this.saveChildren(colony);
    }

    async findById(id: string): Promise<Colony | null> {
        const { colonies, reinforcements } = schema;
        const rows = await this.db
            .select({ colony: colonies, reinforcement: reinforcements })
            .from(colonies)
            .leftJoin(reinforcements, reinforcementsForColony(colonies.id, colonies.resourcesAt))
            .where(eq(colonies.id, id))
            .orderBy(asc(reinforcements.startedAt), asc(reinforcements.id));

        return this.withChildren(
            rows[0]?.colony,
            rows.flatMap(({ reinforcement }) => reinforcement ?? [])
        );
    }

    async findIdentity(id: string): Promise<Pick<Colony, "id" | "accountId"> | null> {
        const { colonies } = schema;
        const [identity] = await this.db
            .select({ id: colonies.id, accountId: colonies.accountId })
            .from(colonies)
            .where(eq(colonies.id, id));
        return identity ?? null;
    }

    async findProfile(id: string): Promise<Pick<Colony, "id" | "accountId" | "profile"> | null> {
        const { colonies } = schema;
        const [found] = await this.db
            .select({
                id: colonies.id,
                accountId: colonies.accountId,
                profile: profileColumns,
            })
            .from(colonies)
            .where(eq(colonies.id, id));
        return found ?? null;
    }

    profilesByIds(ids: Array<string>): ReturnType<ColonyRepository["profilesByIds"]> {
        const { colonies } = schema;
        return this.db
            .select({ id: colonies.id, profile: profileColumns })
            .from(colonies)
            .where(inArray(colonies.id, ids));
    }

    profilesAt(moments: Array<ProfileMoment>): ReturnType<ColonyRepository["profilesAt"]> {
        const { colonies, colonyProfileHistory: history } = schema;
        const at = sql<Date>`moments.at`.mapWith(colonies.resourcesAt);
        const previous = this.db
            .select({ name: history.name, avatar: history.avatar })
            .from(history)
            .where(and(eq(history.colonyId, colonies.id), gte(history.replacedAt, at)))
            .orderBy(asc(history.replacedAt))
            .limit(1)
            .as("previous");

        return this.db
            .select({
                colonyId: colonies.id,
                at,
                current: profileColumns,
                previous: { name: previous.name, avatar: previous.avatar },
            })
            .from(
                sql`jsonb_to_recordset(${JSON.stringify(moments)}::jsonb) as moments("colonyId" uuid, at timestamptz)`
            )
            .innerJoin(colonies, eq(colonies.id, sql`moments."colonyId"`))
            .leftJoinLateral(previous, sql`true`);
    }

    async currentGroupOf(id: string): Promise<string | null> {
        const { colonies } = schema;
        const [row] = await this.db
            .select({ groupId: colonies.profileGroupId })
            .from(colonies)
            .where(eq(colonies.id, id));
        return row?.groupId ?? null;
    }

    async recordProfileReplacement(
        colonyId: string,
        at: Date,
        previous: ProfileIdentity
    ): Promise<void> {
        await this.db
            .insert(schema.colonyProfileHistory)
            .values({ colonyId, replacedAt: at, ...previous })
            .onConflictDoNothing();
    }

    async lockByIds(ids: ReadonlyArray<string>): Promise<void> {
        if (ids.length === 0) {
            return;
        }

        const required = await scoutLockIds(this.db, ids);
        const { colonies } = schema;
        await this.db
            .select({ id: colonies.id })
            .from(colonies)
            .where(inArray(colonies.id, required))
            .orderBy(asc(colonies.id))
            .for("update");

        const locked = new Set(required);
        if ((await scoutLockIds(this.db, ids)).some((id) => !locked.has(id))) {
            throw new RetryColonyLocks();
        }
    }

    async findByIdForUpdate(
        id: string,
        includeEventWindows: Array<string> = []
    ): Promise<Colony | null> {
        await this.lockByIds([id]);
        const [row] = await this.db
            .select()
            .from(schema.colonies)
            .where(eq(schema.colonies.id, id));

        if (!row) {
            return null;
        }

        const { reinforcements } = schema;
        const active = await this.db
            .select()
            .from(reinforcements)
            .where(reinforcementsForColony(row.id, row.resourcesAt))
            .orderBy(asc(reinforcements.startedAt), asc(reinforcements.id));
        return this.withChildren(row, active, includeEventWindows);
    }

    async update(
        colony: Colony,
        { replaceEventClaimsIn = [] }: ColonySaveOptions = {}
    ): Promise<void> {
        const updated = await this.db
            .update(schema.colonies)
            .set({ ...toColonyRow(colony), version: colony.version + 1 })
            .where(
                and(eq(schema.colonies.id, colony.id), eq(schema.colonies.version, colony.version))
            )
            .returning({ id: schema.colonies.id })
            .catch((error: unknown) => {
                if (uniqueViolation(error) === schema.COLONY_NAME_INDEX) {
                    throw ProfileErrors.NAME_TAKEN();
                }
                throw error;
            });

        if (updated.length === 0) {
            throw CommonErrors.CONFLICT("colony was modified concurrently");
        }

        await this.saveChildren(colony, new Set(replaceEventClaimsIn));
        if (colony.scoutResults) {
            await saveScoutResults(this.db, colony.scoutResults);
        }
    }

    async pendingSince(target: ArrivalTarget): Promise<Map<string, Date>> {
        const targetId = target === "spawn" ? schema.marches.spawnId : schema.marches.nodeId;
        const rows = await this.db
            .select({ targetId, earliest: min(schema.marches.arrivesAt) })
            .from(schema.marches)
            .where(and(isNotNull(targetId), isNull(schema.marches.result)))
            .groupBy(targetId);

        return new Map(rows.map((row) => [row.targetId!, row.earliest!]));
    }

    async staleIds(before: Date): Promise<Array<string>> {
        const marches = schema.marches;
        const attacks = schema.colonyAttacks;
        const { colonies, reinforcements, scouts, transfers } = schema;

        const rows = await this.db
            .select({ id: marches.colonyId })
            .from(marches)
            .where(and(isNull(marches.result), lt(marches.arrivesAt, before)))
            .union(
                this.db
                    .select({ id: attacks.defenderColonyId })
                    .from(attacks)
                    .where(and(isNull(attacks.result), lt(attacks.arrivesAt, before)))
            )
            .union(
                this.db
                    .select({ id: reinforcements.senderColonyId })
                    .from(reinforcements)
                    .where(and(not(reinforcements.returned), lt(reinforcements.returnsAt, before)))
            )
            .union(
                this.db
                    .select({ id: reinforcements.hostColonyId })
                    .from(reinforcements)
                    .innerJoin(colonies, eq(colonies.id, reinforcements.hostColonyId))
                    .where(
                        and(
                            lt(reinforcements.recalledAt, before),
                            lt(colonies.resourcesAt, reinforcements.recalledAt)
                        )
                    )
            )
            .union(
                this.db
                    .select({ id: colonies.id })
                    .from(transfers)
                    .innerJoin(colonies, transfersInvolving(colonies.id))
                    .where(
                        and(
                            lt(transfers.arrivesAt, before),
                            transferAfterCheckpoint(colonies.resourcesAt)
                        )
                    )
            )
            .union(
                this.db
                    .select({ id: colonies.id })
                    .from(scouts)
                    .innerJoin(colonies, scoutsInvolving(colonies.id))
                    .where(
                        and(
                            lt(scouts.arrivesAt, before),
                            scoutAfterCheckpoint(colonies.resourcesAt)
                        )
                    )
            );

        return rows.map((row) => row.id);
    }

    async unsettledIds(before: Date): Promise<Array<string>> {
        const { colonies, marches, queueJobs: jobs, scouts, transfers } = schema;

        const rows = await this.db
            .select({ id: colonies.id })
            .from(colonies)
            .where(
                and(
                    lt(colonies.resourcesAt, before),
                    or(
                        sql`exists (${this.db
                            .select({ id: marches.id })
                            .from(marches)
                            .where(
                                and(
                                    eq(marches.colonyId, colonies.id),
                                    eq(marches.returned, false),
                                    lt(marches.startedAt, before)
                                )
                            )})`,
                        sql`exists (${this.db
                            .select({ id: jobs.colonyId })
                            .from(jobs)
                            .where(
                                and(eq(jobs.colonyId, colonies.id), lt(jobs.startedAt, before))
                            )})`,
                        exists(
                            this.db
                                .select({ id: transfers.id })
                                .from(transfers)
                                .where(
                                    and(
                                        eq(transfers.fromColonyId, colonies.id),
                                        transferAfterCheckpoint(colonies.resourcesAt),
                                        lt(transfers.arrivesAt, before)
                                    )
                                )
                        ),
                        exists(
                            this.db
                                .select({ id: scouts.id })
                                .from(scouts)
                                .where(
                                    and(
                                        eq(scouts.senderColonyId, colonies.id),
                                        scoutAfterCheckpoint(colonies.resourcesAt),
                                        lt(scouts.arrivesAt, before)
                                    )
                                )
                        )
                    )
                )
            );

        return rows.map((row) => row.id);
    }

    positions(): Promise<Array<ColonyPosition>> {
        return this.db
            .select({ id: schema.colonies.id, x: schema.colonies.x, y: schema.colonies.y })
            .from(schema.colonies);
    }

    mapColonies(): ReturnType<ColonyRepository["mapColonies"]> {
        const { colonies, allianceMemberships: memberships, alliances } = schema;
        return this.db
            .select({
                id: colonies.id,
                x: colonies.x,
                y: colonies.y,
                profile: profileColumns,
                allianceTag: alliances.tag,
            })
            .from(colonies)
            .leftJoin(
                memberships,
                and(eq(memberships.colonyId, colonies.id), isNull(memberships.leftAt))
            )
            .leftJoin(alliances, eq(alliances.id, memberships.allianceId));
    }

    async findPosition(id: string): Promise<Colony["position"] | null> {
        const { colonies } = schema;
        const [position] = await this.db
            .select({ x: colonies.x, y: colonies.y })
            .from(colonies)
            .where(eq(colonies.id, id));
        return position ?? null;
    }

    async pruneQuestProgress(before: Date): Promise<number> {
        const { colonies, questProgress } = schema;
        const settled = this.db
            .select({ id: colonies.id })
            .from(colonies)
            .where(
                and(
                    eq(colonies.id, questProgress.colonyId),
                    gte(colonies.resourcesAt, questProgress.periodEnd)
                )
            );

        const removed = await this.db
            .delete(questProgress)
            .where(and(lte(questProgress.periodEnd, before), exists(settled)))
            .returning({ colonyId: questProgress.colonyId });

        return removed.length;
    }

    private async withChildren(
        row: ColonyRow | undefined,
        reinforcements: Array<ReinforcementRow>,
        includeEventWindows: Array<string> = []
    ): Promise<Colony | null> {
        if (!row) {
            return null;
        }

        const marches = await this.db
            .select()
            .from(schema.marches)
            .where(eq(schema.marches.colonyId, row.id))
            .orderBy(asc(schema.marches.startedAt), asc(schema.marches.id));
        const reports = await this.db
            .select()
            .from(schema.reports)
            .where(eq(schema.reports.colonyId, row.id))
            .orderBy(asc(schema.reports.at), asc(schema.reports.id));
        const jobs = await this.db
            .select()
            .from(schema.queueJobs)
            .where(eq(schema.queueJobs.colonyId, row.id))
            .orderBy(asc(schema.queueJobs.position));
        const pendingAttacks = await this.db
            .select()
            .from(schema.colonyAttacks)
            .where(
                and(
                    eq(schema.colonyAttacks.defenderColonyId, row.id),
                    isNull(schema.colonyAttacks.result)
                )
            );

        const memberships = await this.db
            .select({
                colonyId: schema.allianceMemberships.colonyId,
                allianceId: schema.allianceMemberships.allianceId,
                joinedAt: schema.allianceMemberships.joinedAt,
                leftAt: schema.allianceMemberships.leftAt,
            })
            .from(schema.allianceMemberships)
            .where(eq(schema.allianceMemberships.colonyId, row.id));

        return {
            ...fromColonyRow(row),
            ...fromJobRows(jobs),
            marches: marches.map(fromMarchRow),
            reinforcements: reinforcements.map(fromReinforcementRow),
            reports: reports.map(fromReportRow),
            incoming: pendingAttacks.map(fromAttackRow),
            events: await this.loadEvents(row.id, row.resourcesAt, includeEventWindows),
            questProgress: await this.loadQuestProgress(row),
            memberships,
            groups: await this.db
                .select({
                    groupId: schema.colonyGroups.groupId,
                    joinedAt: schema.colonyGroups.joinedAt,
                    leftAt: schema.colonyGroups.leftAt,
                })
                .from(schema.colonyGroups)
                .where(eq(schema.colonyGroups.colonyId, row.id))
                .orderBy(asc(schema.colonyGroups.joinedAt)),
        };
    }

    private loadQuestProgress(colony: ColonyRow): Promise<Array<QuestProgress>> {
        const { questProgress } = schema;
        return this.db
            .select({
                questId: questProgress.questId,
                periodStart: questProgress.periodStart,
                periodEnd: questProgress.periodEnd,
                points: questProgress.points,
                claimedSteps: questProgress.claimedSteps,
                stepCredits: questProgress.stepCredits,
                completedAt: questProgress.completedAt,
            })
            .from(questProgress)
            .where(
                and(
                    eq(questProgress.colonyId, colony.id),
                    or(
                        isNull(questProgress.periodEnd),
                        gt(questProgress.periodEnd, colony.resourcesAt)
                    )
                )
            );
    }

    /**
     * Windows that can still change for the colony: those ending after its last settle (facts
     * from then on may score), and those it has points in that are not delivered yet. Scheduled
     * windows are not stored: their progress rows hold them, and settle adds the rest.
     */
    private async loadEvents(
        colonyId: string,
        resourcesAt: Date,
        includeEventWindows: Array<string>
    ): Promise<Array<EventProgress>> {
        const { eventWindows: windows, eventProgress: progress } = schema;
        const explicitlyIncluded =
            includeEventWindows.length > 0
                ? inArray(progress.windowId, includeEventWindows)
                : undefined;
        const oneOff = await this.db
            .select({
                window: windows,
                points: progress.points,
                reachedAt: progress.reachedAt,
                delivered: progress.delivered,
            })
            .from(windows)
            .leftJoin(
                progress,
                and(
                    eq(progress.windowId, sql`${windows.id}::text`),
                    eq(progress.colonyId, colonyId)
                )
            )
            .where(
                or(
                    gt(windows.endsAt, resourcesAt),
                    eq(progress.delivered, false),
                    explicitlyIncluded
                )
            )
            .orderBy(asc(windows.startsAt), asc(windows.id));
        const scheduled = await this.db
            .select()
            .from(progress)
            .where(
                and(
                    eq(progress.colonyId, colonyId),
                    or(eq(progress.delivered, false), explicitlyIncluded),
                    isNotNull(progress.windowTemplateId)
                )
            )
            .orderBy(asc(progress.windowStartsAt), asc(progress.windowId));
        const rows = [
            ...oneOff.map((row) => ({
                window: row.window,
                points: row.points ?? 0,
                reachedAt: row.reachedAt,
                delivered: row.delivered ?? false,
            })),
            ...scheduled.map((row) => ({
                window: {
                    id: row.windowId,
                    templateId: row.windowTemplateId!,
                    startsAt: row.windowStartsAt!,
                    endsAt: row.windowEndsAt!,
                    createdAt: row.windowCreatedAt!,
                },
                points: row.points,
                reachedAt: row.reachedAt,
                delivered: row.delivered,
            })),
        ];
        if (rows.length === 0) {
            return [];
        }

        const windowIds = rows.map((row) => row.window.id);
        const claims = await this.db
            .select()
            .from(schema.eventClaims)
            .where(
                and(
                    eq(schema.eventClaims.colonyId, colonyId),
                    inArray(schema.eventClaims.windowId, windowIds)
                )
            )
            .orderBy(asc(schema.eventClaims.tier));
        const given = await this.db
            .select()
            .from(schema.eventAlliancePoints)
            .where(
                and(
                    eq(schema.eventAlliancePoints.colonyId, colonyId),
                    inArray(schema.eventAlliancePoints.windowId, windowIds)
                )
            );
        const givenToGroups = await this.db
            .select()
            .from(schema.eventGroupPoints)
            .where(
                and(
                    eq(schema.eventGroupPoints.colonyId, colonyId),
                    inArray(schema.eventGroupPoints.windowId, windowIds)
                )
            );
        const givenIn = (windowId: string) => given.filter((entry) => entry.windowId === windowId);
        const givenToGroupsIn = (windowId: string) =>
            givenToGroups.filter((entry) => entry.windowId === windowId);

        return rows.map((row) => ({
            ...row,
            claims: claims
                .filter((claim) => claim.windowId === row.window.id)
                .map(({ tier, scope, allianceId, credit }) => ({
                    tier,
                    scope,
                    allianceId,
                    credit,
                })),
            alliancePoints: Object.fromEntries(
                givenIn(row.window.id).map((entry) => [entry.allianceId, entry.points])
            ),
            allianceReachedAt: reachedAtBy(
                givenIn(row.window.id).map((entry) => [entry.allianceId, entry.reachedAt])
            ),
            groupPoints: Object.fromEntries(
                givenToGroupsIn(row.window.id).map((entry) => [entry.groupId, entry.points])
            ),
            groupReachedAt: reachedAtBy(
                givenToGroupsIn(row.window.id).map((entry) => [entry.groupId, entry.reachedAt])
            ),
        }));
    }

    /**
     * Saves progress where the colony scored or claimed, even if a refund removed all points.
     */
    private async saveEvents(colony: Colony, replaceEventClaimsIn: ReadonlySet<string>) {
        for (const progress of colony.events) {
            const alliancePoints = Object.entries(progress.alliancePoints);
            const groupPoints = Object.entries(progress.groupPoints);
            const { claims } = progress;
            if (
                progress.points === 0 &&
                claims.length === 0 &&
                alliancePoints.length === 0 &&
                groupPoints.length === 0
            ) {
                if (replaceEventClaimsIn.has(progress.window.id)) {
                    await this.db
                        .update(schema.eventProgress)
                        .set({
                            points: 0,
                            reachedAt: progress.reachedAt,
                            delivered: progress.delivered,
                        })
                        .where(
                            and(
                                eq(schema.eventProgress.colonyId, colony.id),
                                eq(schema.eventProgress.windowId, progress.window.id)
                            )
                        );
                }
                continue;
            }

            const { window } = progress;
            const windowId = window.id;
            // A scheduled window isn't stored anywhere else, so its row keeps it.
            const scheduled = scheduleIdOf(windowId) !== null;
            await this.db
                .insert(schema.eventProgress)
                .values({
                    colonyId: colony.id,
                    windowId,
                    points: progress.points,
                    reachedAt: progress.reachedAt,
                    delivered: progress.delivered,
                    windowTemplateId: scheduled ? window.templateId : null,
                    windowStartsAt: scheduled ? window.startsAt : null,
                    windowEndsAt: scheduled ? window.endsAt : null,
                    windowCreatedAt: scheduled ? window.createdAt : null,
                })
                .onConflictDoUpdate({
                    target: [schema.eventProgress.colonyId, schema.eventProgress.windowId],
                    set: {
                        points: progress.points,
                        reachedAt: progress.reachedAt,
                        delivered: progress.delivered,
                    },
                });

            for (const [allianceId, points] of alliancePoints) {
                const reachedAt = progress.allianceReachedAt[allianceId] ?? null;
                await this.db
                    .insert(schema.eventAlliancePoints)
                    .values({ colonyId: colony.id, windowId, allianceId, points, reachedAt })
                    .onConflictDoUpdate({
                        target: [
                            schema.eventAlliancePoints.colonyId,
                            schema.eventAlliancePoints.windowId,
                            schema.eventAlliancePoints.allianceId,
                        ],
                        set: { points, reachedAt },
                    });
            }

            for (const [groupId, points] of groupPoints) {
                const reachedAt = progress.groupReachedAt[groupId] ?? null;
                await this.db
                    .insert(schema.eventGroupPoints)
                    .values({ colonyId: colony.id, windowId, groupId, points, reachedAt })
                    .onConflictDoUpdate({
                        target: [
                            schema.eventGroupPoints.colonyId,
                            schema.eventGroupPoints.windowId,
                            schema.eventGroupPoints.groupId,
                        ],
                        set: { points, reachedAt },
                    });
            }
        }
        await this.saveEventClaims(colony, replaceEventClaimsIn);
    }

    private async saveEventClaims(
        colony: Colony,
        replaceEventClaimsIn: ReadonlySet<string>
    ): Promise<void> {
        const { eventClaims } = schema;
        if (replaceEventClaimsIn.size > 0) {
            const removed = or(
                ...colony.events
                    .filter(({ window }) => replaceEventClaimsIn.has(window.id))
                    .map(({ window, claims }) => {
                        const retained = or(
                            ...claims.map(({ scope, tier }) =>
                                and(eq(eventClaims.scope, scope), eq(eventClaims.tier, tier))
                            )
                        );
                        return and(eq(eventClaims.windowId, window.id), retained && not(retained));
                    })
            );
            if (removed) {
                await this.db
                    .delete(eventClaims)
                    .where(and(eq(eventClaims.colonyId, colony.id), removed));
            }
        }

        const currentClaims = colony.events.flatMap(({ window, claims }) =>
            claims.map((claim) => ({ colonyId: colony.id, windowId: window.id, ...claim }))
        );
        if (currentClaims.length > 0) {
            await this.db.insert(eventClaims).values(currentClaims).onConflictDoNothing();
        }
    }

    /** Ends old stints before opening the next; equal-time moves replace the empty stint. */
    private async saveGroups(colony: Colony) {
        for (const stint of colony.groups) {
            await this.db
                .insert(schema.colonyGroups)
                .values({ colonyId: colony.id, ...stint })
                .onConflictDoUpdate({
                    target: [schema.colonyGroups.colonyId, schema.colonyGroups.joinedAt],
                    set: { groupId: stint.groupId, leftAt: stint.leftAt },
                });
        }
    }

    private async saveChildren(
        colony: Colony,
        replaceEventClaimsIn: ReadonlySet<string> = new Set()
    ) {
        await this.saveLandedAttacks(colony);
        await this.saveReinforcements(colony);
        await this.saveMarches(colony);
        await this.saveReports(colony);
        await this.saveJobs(colony);
        await this.saveEvents(colony, replaceEventClaimsIn);
        await this.saveQuestProgress(colony);
        await this.saveGroups(colony);
    }

    private async saveQuestProgress(colony: Colony): Promise<void> {
        if (colony.questProgress.length === 0) {
            return;
        }

        const { questProgress } = schema;
        await this.db
            .insert(questProgress)
            .values(colony.questProgress.map((progress) => ({ ...progress, colonyId: colony.id })))
            .onConflictDoUpdate({
                target: [questProgress.colonyId, questProgress.questId, questProgress.periodStart],
                set: {
                    periodEnd: sql`excluded.period_end`,
                    points: sql`excluded.points`,
                    claimedSteps: sql`excluded.claimed_steps`,
                    stepCredits: sql`excluded.step_credits`,
                    completedAt: sql`excluded.completed_at`,
                },
            });
    }

    /** Stores the result of each attack this colony's settle has landed; set once, never changed. */
    private async saveLandedAttacks(colony: Colony) {
        for (const attack of colony.incoming.filter((incoming) => incoming.result)) {
            await this.db
                .update(schema.colonyAttacks)
                .set({ result: attack.result })
                .where(
                    and(
                        eq(schema.colonyAttacks.marchId, attack.marchId),
                        isNull(schema.colonyAttacks.result)
                    )
                );
        }
    }

    /**
     * The host stores each deployment's fights, and a wipe-out as its end unless it was recalled
     * earlier; the sender stores its returns. Only the host writes the end: a sender that wrote it
     * first would make the host's own replay of that landing see the troops already gone.
     */
    private async saveReinforcements(colony: Colony): Promise<void> {
        const { reinforcements } = schema;
        for (const row of colony.reinforcements) {
            if (row.hostColonyId !== colony.id || row.defences.length === 0) {
                continue;
            }
            await this.db
                .update(reinforcements)
                .set({ defences: toStoredDefences(row.defences) })
                .where(
                    and(eq(reinforcements.id, row.id), eq(reinforcements.hostColonyId, colony.id))
                );
            if (row.recall) {
                await this.db
                    .update(reinforcements)
                    .set({ recalledAt: row.recall.at, returnsAt: row.recall.returnsAt })
                    .where(
                        and(
                            eq(reinforcements.id, row.id),
                            or(
                                isNull(reinforcements.recalledAt),
                                gt(reinforcements.recalledAt, row.recall.at)
                            )
                        )
                    );
            }
        }
        await this.saveReinforcementReturns(colony);
    }

    private async saveReinforcementReturns(colony: Colony): Promise<void> {
        const ids = colony.reinforcements
            .filter((row) => row.senderColonyId === colony.id && row.returned)
            .map((row) => row.id);
        if (ids.length > 0) {
            const { reinforcements } = schema;
            await this.db
                .update(reinforcements)
                .set({ returned: true })
                .where(
                    and(
                        eq(reinforcements.senderColonyId, colony.id),
                        inArray(reinforcements.id, ids)
                    )
                );
        }
    }

    /** Replaces the colony's march rows; the list is short, so a rewrite beats diffing. */
    private async saveMarches(colony: Colony) {
        await this.db.delete(schema.marches).where(eq(schema.marches.colonyId, colony.id));

        if (colony.marches.length > 0) {
            await this.db
                .insert(schema.marches)
                .values(colony.marches.map((march) => toMarchRow(colony.id, march)));
        }
    }

    /** Same as saveMarches: the inbox is capped at KEPT_REPORTS rows, so a rewrite is cheap. */
    private async saveReports(colony: Colony) {
        await this.db.delete(schema.reports).where(eq(schema.reports.colonyId, colony.id));

        if (colony.reports.length > 0) {
            await this.db
                .insert(schema.reports)
                .values(colony.reports.map((report) => toReportRow(colony.id, report)));
        }
    }

    /** Same as saveMarches: a few jobs per colony at most. */
    private async saveJobs(colony: Colony) {
        await this.db.delete(schema.queueJobs).where(eq(schema.queueJobs.colonyId, colony.id));

        const rows = toJobRows(colony);
        if (rows.length > 0) {
            await this.db.insert(schema.queueJobs).values(rows);
        }
    }
}
