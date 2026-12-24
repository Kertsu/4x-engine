import {
    BaseBlockTaken,
    BaseErrors,
    CommonErrors,
    ProfileErrors,
    RetryWork,
    type AnchorRange,
    type Base,
    type BasePosition,
    type BaseRepository,
    type BaseSaveOptions,
    type LockWait,
    type NodePoint,
    type ProfileIdentity,
    type ProfileMoment,
    scheduleIdOf,
    type ShieldParts,
    type SpawnPoint,
    type Tile,
    type EventProgress,
    type QuestProgress,
    type ContentPack,
    withPower,
} from "@4x-engine/core";
import {
    and,
    asc,
    between,
    eq,
    exists,
    gt,
    gte,
    inArray,
    isNull,
    lt,
    lte,
    min,
    not,
    or,
    sql,
    type SQL,
} from "drizzle-orm";

import { BASE_BLOCK_LOCK_CLASS, BASE_NAME_LOCK_CLASS } from "../config/advisory-locks.js";
import type { Executor } from "../config/database.js";
import { uniqueViolation } from "../error/postgres-errors.js";
import {
    fromAttackRow,
    fromBaseRow,
    fromJobRows,
    fromMarchRow,
    toBaseRow,
    toJobRows,
    toMarchRow,
    type BaseRow,
} from "../mapper/base-mapper.js";
import {
    fromReinforcementRow,
    toStoredDefences,
    type ReinforcementRow,
} from "../mapper/reinforcement-mapper.js";
import { rowChanges } from "../mapper/row-changes.js";
import * as schema from "../schema.js";
import type { PendingSnapshots } from "../unit-of-work/pending-snapshots.js";
import { withLockWait } from "../unit-of-work/pg-transaction.js";
import { waitBriefly } from "./brief-wait.js";
import { ANALYTICS_OFF, PgAnalyticsRepository } from "./pg-analytics-repository.js";
import { PgEventRepository } from "./pg-event-repository.js";
import { reinforcementsForBase } from "./pg-reinforcement-repository.js";
import { PgReportRepository } from "./pg-report-repository.js";
import {
    saveScoutResults,
    scoutAfterCheckpoint,
    scoutLockIds,
    scoutsInvolving,
} from "./pg-scout-repository.js";
import { transferAfterCheckpoint, transfersInvolving } from "./pg-transfer-repository.js";
import { shieldColumns, withShieldStates } from "./shield-columns.js";

/** Two bases may not share a tile of one map; see the bases table. */
const POSITION_CONSTRAINT = "bases_position_key";

const profileColumns = {
    name: schema.bases.name,
    avatar: schema.bases.avatar,
    frame: schema.bases.frame,
    motto: schema.bases.motto,
    unlocks: schema.bases.unlocks,
    renamedAt: schema.bases.renamedAt,
};

/** The key of a block's lock, within BASE_BLOCK_LOCK_CLASS. */
function blockLockKey(mapWorldId: string, { x, y }: Tile): SQL {
    return sql`hashtext(${mapWorldId}::text || ' ' || ${x}::int || ' ' || ${y}::int)`;
}

/** Reached times by id, leaving out rows saved before they were kept. */
function reachedAtBy(entries: Array<[string, Date | null]>): Record<string, Date> {
    return Object.fromEntries(
        entries.flatMap(([id, reachedAt]) => (reachedAt === null ? [] : [[id, reachedAt]]))
    );
}

/**
 * Bases and the parts stored in their own tables: marches, queue jobs, and the attacks on them.
 * A save also adds the reports the base filed and the facts it recorded for analytics, and writes
 * only the marches and jobs that changed.
 */
export class PgBaseRepository implements BaseRepository {
    constructor(
        private readonly db: Executor,
        /** Takes the event snapshots its saves need, when the unit of work ends. */
        private readonly snapshots: PendingSnapshots,
        private readonly analytics = new PgAnalyticsRepository(db, ANALYTICS_OFF),
        /** What each save works out the base's power with; without it, a save keeps the last one. */
        private readonly pack?: ContentPack
    ) {}

    async insert(base: Base): Promise<void> {
        try {
            await this.db.insert(schema.bases).values(this.rowOf(base));
        } catch (error) {
            const constraint = uniqueViolation(error);

            if (constraint === POSITION_CONSTRAINT) {
                throw new BaseBlockTaken();
            }
            if (constraint === schema.BASE_NAME_INDEX) {
                throw ProfileErrors.NAME_TAKEN();
            }
            if (constraint === schema.BASE_ACCOUNT_WORLD_KEY) {
                throw BaseErrors.BASE_LIMIT_REACHED();
            }
            throw error;
        }

        await this.saveChildren(base);
    }

    async findById(id: string): Promise<Base | null> {
        const { bases, reinforcements } = schema;
        const rows = await this.db
            .select({ base: bases, reinforcement: reinforcements })
            .from(bases)
            .leftJoin(reinforcements, reinforcementsForBase(bases.id, bases.resourcesAt))
            .where(eq(bases.id, id))
            .orderBy(asc(reinforcements.startedAt), asc(reinforcements.id));

        return this.withChildren(
            rows[0]?.base,
            rows.flatMap(({ reinforcement }) => reinforcement ?? [])
        );
    }

    async findIdentity(id: string): Promise<Pick<Base, "id" | "accountId" | "homeWorldId"> | null> {
        const { bases } = schema;
        const [identity] = await this.db
            .select({ id: bases.id, accountId: bases.accountId, homeWorldId: bases.homeWorldId })
            .from(bases)
            .where(eq(bases.id, id));
        return identity ?? null;
    }

    async findVersion(id: string): Promise<Pick<Base, "id" | "accountId" | "version"> | null> {
        const { bases } = schema;
        const [row] = await this.db
            .select({ id: bases.id, accountId: bases.accountId, version: bases.version })
            .from(bases)
            .where(eq(bases.id, id));
        return row ?? null;
    }

    async listByAccount(accountId: string): ReturnType<BaseRepository["listByAccount"]> {
        const { bases, worlds } = schema;
        const rows = await this.db
            .select({
                id: bases.id,
                profile: profileColumns,
                vipPoints: bases.vipPoints,
                power: bases.power,
                buildings: bases.buildings,
                world: worlds,
            })
            .from(bases)
            .innerJoin(worlds, eq(worlds.id, bases.homeWorldId))
            .where(eq(bases.accountId, accountId))
            .orderBy(asc(worlds.number));

        return rows.map(({ world, ...base }) => ({
            base,
            world,
        }));
    }

    async findProfile(id: string): ReturnType<BaseRepository["findProfile"]> {
        const { bases } = schema;
        const [found] = await this.db
            .select({
                id: bases.id,
                accountId: bases.accountId,
                profile: profileColumns,
                vipPoints: bases.vipPoints,
            })
            .from(bases)
            .where(eq(bases.id, id));
        return found ?? null;
    }

    async findPublicProfile(
        id: string,
        shieldParts: ShieldParts
    ): ReturnType<BaseRepository["findPublicProfile"]> {
        const { bases } = schema;
        const isBase = eq(bases.id, id);
        const rows = await this.db
            .select({
                id: bases.id,
                profile: profileColumns,
                vipPoints: bases.vipPoints,
                power: bases.power,
                shield: shieldColumns(shieldParts, isBase),
            })
            .from(bases)
            .where(isBase);
        const [found] = withShieldStates(shieldParts, rows);
        return found ?? null;
    }

    profilesByIds(ids: Array<string>): ReturnType<BaseRepository["profilesByIds"]> {
        const { bases } = schema;
        return this.db
            .select({
                id: bases.id,
                profile: profileColumns,
                vipPoints: bases.vipPoints,
                power: bases.power,
            })
            .from(bases)
            .where(inArray(bases.id, ids));
    }

    profilesAt(moments: Array<ProfileMoment>): ReturnType<BaseRepository["profilesAt"]> {
        const { bases, baseProfileHistory: history } = schema;
        const at = sql<Date>`moments.at`.mapWith(bases.resourcesAt);
        const previous = this.db
            .select({ name: history.name, avatar: history.avatar })
            .from(history)
            .where(and(eq(history.baseId, bases.id), gte(history.replacedAt, at)))
            .orderBy(asc(history.replacedAt))
            .limit(1)
            .as("previous");

        return this.db
            .select({
                baseId: bases.id,
                at,
                current: profileColumns,
                previous: { name: previous.name, avatar: previous.avatar },
            })
            .from(
                sql`jsonb_to_recordset(${JSON.stringify(moments)}::jsonb) as moments("baseId" uuid, at timestamptz)`
            )
            .innerJoin(bases, eq(bases.id, sql`moments."baseId"`))
            .leftJoinLateral(previous, sql`true`);
    }

    async forgetProfileHistory(baseIds: ReadonlyArray<string>): Promise<void> {
        if (baseIds.length === 0) {
            return;
        }

        await this.db
            .delete(schema.baseProfileHistory)
            .where(inArray(schema.baseProfileHistory.baseId, [...baseIds]));
    }

    async recordProfileReplacement(
        baseId: string,
        at: Date,
        previous: ProfileIdentity
    ): Promise<void> {
        await this.db
            .insert(schema.baseProfileHistory)
            .values({ baseId, replacedAt: at, ...previous })
            .onConflictDoNothing();
    }

    async lockByIds(
        ids: ReadonlyArray<string>,
        wait?: LockWait
    ): Promise<ReadonlyMap<string, Date>> {
        if (ids.length === 0) {
            return new Map();
        }

        const required = await scoutLockIds(this.db, ids);
        const { bases } = schema;
        const rows = await withLockWait(this.db, wait, () =>
            this.db
                .select({ id: bases.id, settledTo: bases.resourcesAt })
                .from(bases)
                // One parameter however many there are: a statement takes 65,535 at most.
                .where(sql`${bases.id} = any(${sql.param(required)}::uuid[])`)
                .orderBy(asc(bases.id))
                .for("update")
        );

        const locked = new Set(required);
        if ((await scoutLockIds(this.db, ids)).some((id) => !locked.has(id))) {
            throw new RetryWork();
        }

        return new Map(rows.map(({ id, settledTo }) => [id, settledTo]));
    }

    async lockForPost(id: string): Promise<void> {
        const { bases } = schema;
        // Not "share": Postgres lets new share locks pass a waiting "update".
        await waitBriefly(this.db, () =>
            this.db
                .select({ id: bases.id })
                .from(bases)
                .where(eq(bases.id, id))
                .for("no key update")
        );
    }

    async lockName(homeWorldId: string, name: string): Promise<void> {
        await this.db.execute(sql`
            select pg_advisory_xact_lock(
                ${BASE_NAME_LOCK_CLASS},
                hashtext(${homeWorldId}::text || ' ' || ${schema.baseNameKey(sql`${name}::text`)})
            )
        `);
    }

    async takenNames({
        homeWorldId,
        names,
        exceptBaseId,
    }: {
        homeWorldId: string;
        names: ReadonlyArray<string>;
        exceptBaseId: string;
    }): Promise<Set<string>> {
        // One probe of the name index per candidate: its columns, and its expression on both sides.
        const { rows } = await this.db.execute<{ name: string }>(sql`
            select candidate.name from unnest(${sql.param(names)}::text[]) as candidate(name)
            where exists (
                select from ${schema.bases}
                where ${schema.bases.homeWorldId} = ${homeWorldId}
                and ${schema.baseNameKey(schema.bases.name)} = ${schema.baseNameKey(sql`candidate.name`)}
                and ${schema.bases.id} <> ${exceptBaseId}
            )
        `);
        return new Set(rows.map((row) => row.name));
    }

    async findByIdForUpdate(
        id: string,
        includeEventWindows: Array<string> = []
    ): Promise<Base | null> {
        await this.lockByIds([id]);
        const [row] = await this.db.select().from(schema.bases).where(eq(schema.bases.id, id));

        if (!row) {
            return null;
        }

        const { reinforcements } = schema;
        const active = await this.db
            .select()
            .from(reinforcements)
            .where(reinforcementsForBase(row.id, row.resourcesAt))
            .orderBy(asc(reinforcements.startedAt), asc(reinforcements.id));
        return this.withChildren(row, active, includeEventWindows);
    }

    async update(base: Base, { replaceEventClaimsIn = [] }: BaseSaveOptions = {}): Promise<void> {
        const updated = await this.db
            .update(schema.bases)
            .set({ ...this.rowOf(base), version: base.version + 1 })
            .where(and(eq(schema.bases.id, base.id), eq(schema.bases.version, base.version)))
            .returning({ id: schema.bases.id })
            .catch((error: unknown) => {
                if (uniqueViolation(error) === schema.BASE_NAME_INDEX) {
                    throw ProfileErrors.NAME_TAKEN();
                }
                throw error;
            });

        if (updated.length === 0) {
            throw CommonErrors.CONFLICT("base was modified concurrently");
        }

        await this.saveChildren(base, new Set(replaceEventClaimsIn));
        if (base.scoutResults) {
            await saveScoutResults(this.db, base.scoutResults);
        }
    }

    /** The one way to a row that `insert` and `update` write, so every save stores the power. */
    private rowOf(base: Base): BaseRow {
        return toBaseRow(this.pack ? withPower(this.pack, base) : base);
    }

    async pendingSince(point: SpawnPoint | NodePoint): Promise<Date | null> {
        const { marches } = schema;
        const atTarget =
            "spawnId" in point
                ? eq(marches.spawnId, point.spawnId)
                : eq(marches.nodeId, point.nodeId);
        const [row] = await this.db
            .select({ earliest: min(marches.arrivesAt) })
            .from(marches)
            .where(and(eq(marches.worldId, point.worldId), atTarget, isNull(marches.result)));

        return row?.earliest ?? null;
    }

    async staleIds(before: Date): Promise<Array<string>> {
        const marches = schema.marches;
        const attacks = schema.baseAttacks;
        const { bases, reinforcements, scouts, transfers } = schema;

        const rows = await this.db
            .select({ id: marches.baseId })
            .from(marches)
            .where(and(isNull(marches.result), lt(marches.arrivesAt, before)))
            .union(
                this.db
                    .select({ id: attacks.defenderBaseId })
                    .from(attacks)
                    .where(and(isNull(attacks.result), lt(attacks.arrivesAt, before)))
            )
            .union(
                this.db
                    .select({ id: reinforcements.senderBaseId })
                    .from(reinforcements)
                    .where(and(not(reinforcements.returned), lt(reinforcements.returnsAt, before)))
            )
            .union(
                this.db
                    .select({ id: reinforcements.hostBaseId })
                    .from(reinforcements)
                    .innerJoin(bases, eq(bases.id, reinforcements.hostBaseId))
                    .where(
                        and(
                            lt(reinforcements.recalledAt, before),
                            lt(bases.resourcesAt, reinforcements.recalledAt)
                        )
                    )
            )
            .union(
                this.db
                    .select({ id: bases.id })
                    .from(transfers)
                    .innerJoin(bases, transfersInvolving(bases.id))
                    .where(
                        and(
                            lt(transfers.arrivesAt, before),
                            transferAfterCheckpoint(bases.resourcesAt)
                        )
                    )
            )
            .union(
                this.db
                    .select({ id: bases.id })
                    .from(scouts)
                    .innerJoin(bases, scoutsInvolving(bases.id))
                    .where(
                        and(lt(scouts.arrivesAt, before), scoutAfterCheckpoint(bases.resourcesAt))
                    )
            );

        return rows.map((row) => row.id);
    }

    async unsettledIds(before: Date): Promise<Array<string>> {
        const { arrivalBases, bases, marches, queueJobs: jobs, scouts, transfers } = schema;

        const rows = await this.db
            .select({ id: bases.id })
            .from(bases)
            .where(
                and(
                    lt(bases.resourcesAt, before),
                    or(
                        sql`exists (${this.db
                            .select({ id: marches.id })
                            .from(marches)
                            .where(
                                and(
                                    eq(marches.baseId, bases.id),
                                    eq(marches.returned, false),
                                    lt(marches.startedAt, before)
                                )
                            )})`,
                        sql`exists (${this.db
                            .select({ id: jobs.baseId })
                            .from(jobs)
                            .where(and(eq(jobs.baseId, bases.id), lt(jobs.startedAt, before)))})`,
                        exists(
                            this.db
                                .select({ id: transfers.id })
                                .from(transfers)
                                .where(
                                    and(
                                        eq(transfers.fromBaseId, bases.id),
                                        transferAfterCheckpoint(bases.resourcesAt),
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
                                        eq(scouts.senderBaseId, bases.id),
                                        scoutAfterCheckpoint(bases.resourcesAt),
                                        lt(scouts.arrivesAt, before)
                                    )
                                )
                        ),
                        // An arrival it lists that is still on the list: catching the base up
                        // applies it.
                        exists(
                            this.db
                                .select({ id: arrivalBases.arrivalId })
                                .from(arrivalBases)
                                .where(
                                    and(
                                        eq(arrivalBases.baseId, bases.id),
                                        lt(arrivalBases.dueAt, before)
                                    )
                                )
                        )
                    )
                )
            );

        return rows.map((row) => row.id);
    }

    async freeBlocks(mapWorldId: string, blocks: ReadonlyArray<Tile>): Promise<Array<Tile>> {
        // One probe of the position index per block, in the order asked: a lateral subquery with a
        // limit is never turned into a join that reads the map's bases, however few they are.
        const { rows } = await this.db.execute<{ x: number; y: number }>(sql`
            select block.x, block.y
            from unnest(
                ${sql.param(blocks.map(({ x }) => x))}::int[],
                ${sql.param(blocks.map(({ y }) => y))}::int[]
            ) with ordinality as block(x, y, number)
            left join lateral (
                select true as taken from ${schema.bases}
                where ${schema.bases.mapWorldId} = ${mapWorldId}
                    and ${schema.bases.x} = block.x
                    and ${schema.bases.y} = block.y
                limit 1
            ) as base on true
            where base.taken is null
            order by block.number
        `);
        return rows.map(({ x, y }) => ({ x, y }));
    }

    async tryLockBlock(mapWorldId: string, block: Tile): Promise<boolean> {
        const {
            rows: [{ locked }],
        } = await this.db.execute<{ locked: boolean }>(sql`
            select pg_try_advisory_xact_lock(${BASE_BLOCK_LOCK_CLASS}, ${blockLockKey(mapWorldId, block)})
                as locked
        `);
        return locked;
    }

    async lockBlock(mapWorldId: string, block: Tile): Promise<void> {
        await this.db.execute(sql`
            select pg_advisory_xact_lock(${BASE_BLOCK_LOCK_CLASS}, ${blockLockKey(mapWorldId, block)})
        `);
    }

    positions(mapWorldId: string): Promise<Array<BasePosition>> {
        const { bases } = schema;
        return this.db
            .select({ id: bases.id, x: bases.x, y: bases.y })
            .from(bases)
            .where(eq(bases.mapWorldId, mapWorldId));
    }

    async mapBases(
        mapWorldId: string,
        shieldParts: ShieldParts,
        anchors?: AnchorRange
    ): ReturnType<BaseRepository["mapBases"]> {
        const { bases, allianceMemberships: memberships, alliances } = schema;
        // Asked of each base on its own, so only the memberships of this map's bases are read,
        // one probe of the current membership's index each, however many other worlds there are.
        // Drizzle leaves a select's columns unqualified, so the subquery names its own.
        const allianceTag = sql<string | null>`(
            select alliance.tag from ${memberships} as membership
            join ${alliances} as alliance on alliance.id = membership.alliance_id
            where membership.base_id = ${bases}.id and membership.left_at is null
        )`;
        const isShown = and(
            eq(bases.mapWorldId, mapWorldId),
            anchors && between(bases.x, anchors.minX, anchors.maxX),
            anchors && between(bases.y, anchors.minY, anchors.maxY)
        );
        const rows = await this.db
            .select({
                id: bases.id,
                homeWorldId: bases.homeWorldId,
                x: bases.x,
                y: bases.y,
                profile: profileColumns,
                vipPoints: bases.vipPoints,
                power: bases.power,
                allianceTag,
                shield: shieldColumns(shieldParts, isShown),
            })
            .from(bases)
            .where(isShown)
            .orderBy(asc(bases.x), asc(bases.y));

        return withShieldStates(shieldParts, rows);
    }

    async findLocation(id: string): Promise<Pick<Base, "mapWorldId" | "position"> | null> {
        const { bases } = schema;
        const [location] = await this.db
            .select({ mapWorldId: bases.mapWorldId, x: bases.x, y: bases.y })
            .from(bases)
            .where(eq(bases.id, id));
        return location ? { mapWorldId: location.mapWorldId, position: location } : null;
    }

    async pruneQuestProgress(before: Date): Promise<number> {
        const { bases, questProgress } = schema;
        const settled = this.db
            .select({ id: bases.id })
            .from(bases)
            .where(
                and(
                    eq(bases.id, questProgress.baseId),
                    gte(bases.resourcesAt, questProgress.periodEnd)
                )
            );

        const removed = await this.db
            .delete(questProgress)
            .where(and(lte(questProgress.periodEnd, before), exists(settled)))
            .returning({ baseId: questProgress.baseId });

        return removed.length;
    }

    private async withChildren(
        row: BaseRow | undefined,
        reinforcements: Array<ReinforcementRow>,
        includeEventWindows: Array<string> = []
    ): Promise<Base | null> {
        if (!row) {
            return null;
        }

        const marches = await this.db
            .select()
            .from(schema.marches)
            .where(eq(schema.marches.baseId, row.id))
            .orderBy(asc(schema.marches.startedAt), asc(schema.marches.id));
        const jobs = await this.db
            .select()
            .from(schema.queueJobs)
            .where(eq(schema.queueJobs.baseId, row.id))
            .orderBy(asc(schema.queueJobs.position));
        const pendingAttacks = await this.db
            .select()
            .from(schema.baseAttacks)
            .where(
                and(
                    eq(schema.baseAttacks.defenderBaseId, row.id),
                    isNull(schema.baseAttacks.result)
                )
            );

        const memberships = await this.db
            .select({
                baseId: schema.allianceMemberships.baseId,
                allianceId: schema.allianceMemberships.allianceId,
                joinedAt: schema.allianceMemberships.joinedAt,
                leftAt: schema.allianceMemberships.leftAt,
            })
            .from(schema.allianceMemberships)
            .where(eq(schema.allianceMemberships.baseId, row.id));

        return {
            ...fromBaseRow(row),
            ...fromJobRows(jobs),
            marches: marches.map(fromMarchRow),
            reinforcements: reinforcements.map(fromReinforcementRow),
            reports: [],
            analytics: [],
            incoming: pendingAttacks.map(fromAttackRow),
            events: await this.loadEvents(row.id, row.resourcesAt, includeEventWindows),
            questProgress: await this.loadQuestProgress(row),
            memberships,
        };
    }

    private loadQuestProgress(base: BaseRow): Promise<Array<QuestProgress>> {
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
                    eq(questProgress.baseId, base.id),
                    or(
                        isNull(questProgress.periodEnd),
                        gt(questProgress.periodEnd, base.resourcesAt)
                    )
                )
            );
    }

    /**
     * Windows that can still change for the base: those ending after its last settle (facts
     * from then on may score), and those it has points in that are not delivered yet. Scheduled
     * windows are not stored: their progress rows hold them, and settle adds the rest.
     */
    private async loadEvents(
        baseId: string,
        resourcesAt: Date,
        includeEventWindows: Array<string>
    ): Promise<Array<EventProgress>> {
        const { eventWindows: windows, eventProgress: progress } = schema;
        const own = await this.db
            .select()
            .from(progress)
            .where(
                and(
                    eq(progress.baseId, baseId),
                    or(
                        eq(progress.delivered, false),
                        includeEventWindows.length > 0
                            ? inArray(progress.windowId, includeEventWindows)
                            : undefined
                    )
                )
            )
            .orderBy(asc(progress.windowStartsAt), asc(progress.windowId));
        const ownOneOffIds = own
            .map((row) => row.windowId)
            .filter((windowId) => scheduleIdOf(windowId) === null);
        // The windows are looked up by id, not joined: a join would read every window ever held.
        const oneOff = await this.db
            .select()
            .from(windows)
            .where(
                or(
                    gt(windows.endsAt, resourcesAt),
                    ownOneOffIds.length > 0 ? inArray(windows.id, ownOneOffIds) : undefined
                )
            )
            .orderBy(asc(windows.startsAt), asc(windows.id));
        const ownByWindowId = new Map(own.map((row) => [row.windowId, row]));
        const rows = [
            ...oneOff.map((window) => {
                const row = ownByWindowId.get(window.id);
                return {
                    window,
                    points: row?.points ?? 0,
                    reachedAt: row?.reachedAt ?? null,
                    delivered: row?.delivered ?? false,
                };
            }),
            ...own
                .filter((row) => row.windowTemplateId !== null)
                .map((row) => ({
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

        const snapshotted = await new PgEventRepository(this.db, this.snapshots).withSnapshots(
            rows.map((row) => row.window)
        );
        const windowIds = snapshotted.map((window) => window.id);
        const claims = await this.db
            .select()
            .from(schema.eventClaims)
            .where(
                and(
                    eq(schema.eventClaims.baseId, baseId),
                    inArray(schema.eventClaims.windowId, windowIds)
                )
            )
            .orderBy(asc(schema.eventClaims.tier));
        const given = await this.db
            .select()
            .from(schema.eventAlliancePoints)
            .where(
                and(
                    eq(schema.eventAlliancePoints.baseId, baseId),
                    inArray(schema.eventAlliancePoints.windowId, windowIds)
                )
            );
        const givenToWorlds = await this.db
            .select()
            .from(schema.eventWorldPoints)
            .where(
                and(
                    eq(schema.eventWorldPoints.baseId, baseId),
                    inArray(schema.eventWorldPoints.windowId, windowIds)
                )
            );
        const givenIn = (windowId: string) => given.filter((entry) => entry.windowId === windowId);
        const givenToWorldsIn = (windowId: string) =>
            givenToWorlds.filter((entry) => entry.windowId === windowId);

        return rows.map((row, index) => ({
            ...row,
            window: snapshotted[index],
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
            worldPoints: Object.fromEntries(
                givenToWorldsIn(row.window.id).map((entry) => [entry.worldId, entry.points])
            ),
            worldReachedAt: reachedAtBy(
                givenToWorldsIn(row.window.id).map((entry) => [entry.worldId, entry.reachedAt])
            ),
        }));
    }

    /**
     * Saves progress where the base scored or claimed, even if a refund removed all points. Such
     * a row is still marked delivered, so it is not loaded forever and cleanup can take it.
     */
    private async saveEvents(base: Base, replaceEventClaimsIn: ReadonlySet<string>) {
        this.snapshots.noteSaved(base);
        for (const progress of base.events) {
            const alliancePoints = Object.entries(progress.alliancePoints);
            const worldPoints = Object.entries(progress.worldPoints);
            const { claims } = progress;
            if (
                progress.points === 0 &&
                claims.length === 0 &&
                alliancePoints.length === 0 &&
                worldPoints.length === 0
            ) {
                if (progress.delivered || replaceEventClaimsIn.has(progress.window.id)) {
                    await this.db
                        .update(schema.eventProgress)
                        .set({
                            points: 0,
                            reachedAt: progress.reachedAt,
                            delivered: progress.delivered,
                        })
                        .where(
                            and(
                                eq(schema.eventProgress.baseId, base.id),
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
                    baseId: base.id,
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
                    target: [schema.eventProgress.baseId, schema.eventProgress.windowId],
                    set: {
                        points: progress.points,
                        reachedAt: progress.reachedAt,
                        delivered: progress.delivered,
                        windowEndsAt: scheduled ? window.endsAt : null,
                    },
                });

            for (const [allianceId, points] of alliancePoints) {
                const reachedAt = progress.allianceReachedAt[allianceId] ?? null;
                await this.db
                    .insert(schema.eventAlliancePoints)
                    .values({
                        baseId: base.id,
                        windowId,
                        allianceId,
                        windowEndsAt: window.endsAt,
                        points,
                        reachedAt,
                    })
                    .onConflictDoUpdate({
                        target: [
                            schema.eventAlliancePoints.baseId,
                            schema.eventAlliancePoints.windowId,
                            schema.eventAlliancePoints.allianceId,
                        ],
                        set: { windowEndsAt: window.endsAt, points, reachedAt },
                    });
            }

            for (const [worldId, points] of worldPoints) {
                const reachedAt = progress.worldReachedAt[worldId] ?? null;
                await this.db
                    .insert(schema.eventWorldPoints)
                    .values({ baseId: base.id, windowId, worldId, points, reachedAt })
                    .onConflictDoUpdate({
                        target: [
                            schema.eventWorldPoints.baseId,
                            schema.eventWorldPoints.windowId,
                            schema.eventWorldPoints.worldId,
                        ],
                        set: { points, reachedAt },
                    });
            }
        }
        await this.saveEventClaims(base, replaceEventClaimsIn);
    }

    private async saveEventClaims(
        base: Base,
        replaceEventClaimsIn: ReadonlySet<string>
    ): Promise<void> {
        const { eventClaims } = schema;
        if (replaceEventClaimsIn.size > 0) {
            const removed = or(
                ...base.events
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
                    .where(and(eq(eventClaims.baseId, base.id), removed));
            }
        }

        const currentClaims = base.events.flatMap(({ window, claims }) =>
            claims.map((claim) => ({ baseId: base.id, windowId: window.id, ...claim }))
        );
        if (currentClaims.length > 0) {
            await this.db.insert(eventClaims).values(currentClaims).onConflictDoNothing();
        }
    }

    private async saveChildren(base: Base, replaceEventClaimsIn: ReadonlySet<string> = new Set()) {
        await this.saveLandedAttacks(base);
        await this.saveReinforcements(base);
        await this.saveMarches(base);
        await new PgReportRepository(this.db).add(
            base.reports.map((report) => ({ baseId: base.id, report }))
        );
        await this.saveJobs(base);
        await this.saveEvents(base, replaceEventClaimsIn);
        await this.saveQuestProgress(base);
        await this.analytics.appendFacts(base);
    }

    private async saveQuestProgress(base: Base): Promise<void> {
        if (base.questProgress.length === 0) {
            return;
        }

        const { questProgress } = schema;
        await this.db
            .insert(questProgress)
            .values(base.questProgress.map((progress) => ({ ...progress, baseId: base.id })))
            .onConflictDoUpdate({
                target: [questProgress.baseId, questProgress.questId, questProgress.periodStart],
                set: {
                    periodEnd: sql`excluded.period_end`,
                    points: sql`excluded.points`,
                    claimedSteps: sql`excluded.claimed_steps`,
                    stepCredits: sql`excluded.step_credits`,
                    completedAt: sql`excluded.completed_at`,
                },
            });
    }

    /**
     * Stores the result of each attack this base's settle has landed; set once, never changed.
     * Throws `RetryWork` when one of them is gone: its march was recalled after the base was
     * loaded, so the base was settled as if a march had landed that turned around. An attack that
     * has its result already isn't gone, as when a unit of work saves the same base twice.
     */
    private async saveLandedAttacks(base: Base) {
        const { baseAttacks } = schema;
        for (const attack of base.incoming.filter((incoming) => incoming.result)) {
            const result = JSON.stringify(attack.result);
            const saved = await this.db
                .update(baseAttacks)
                .set({ result: sql`coalesce(${baseAttacks.result}, ${result}::jsonb)` })
                .where(eq(baseAttacks.marchId, attack.marchId))
                .returning({ id: baseAttacks.marchId });
            if (saved.length === 0) {
                throw new RetryWork();
            }
        }
    }

    /**
     * The host stores each deployment's fights, and a wipe-out as its end unless it was recalled
     * earlier; the sender stores its returns. Only the host writes the end: a sender that wrote it
     * first would make the host's own replay of that landing see the troops already gone.
     */
    private async saveReinforcements(base: Base): Promise<void> {
        const { reinforcements } = schema;
        const hosted = base.reinforcements.filter(
            (row) => row.hostBaseId === base.id && row.defences.length > 0
        );
        const returnedIds = base.reinforcements
            .filter((row) => row.senderBaseId === base.id && row.returned)
            .map((row) => row.id);
        // A single row needs no order, so it costs no query.
        const writtenIds = [...hosted.map((row) => row.id), ...returnedIds];
        if (writtenIds.length > 1) {
            await this.lockReinforcements(writtenIds);
        }

        for (const { id, defences, recall } of hosted) {
            // One update: Postgres checks the foreign keys of a row again when a transaction
            // updates it a second time, and would wait for the sender's base, which isn't locked.
            const endsEarlier =
                recall &&
                or(isNull(reinforcements.recalledAt), gt(reinforcements.recalledAt, recall.at));
            await this.db
                .update(reinforcements)
                .set({
                    defences: toStoredDefences(defences),
                    ...(recall && {
                        recalledAt: sql`case when ${endsEarlier} then ${recall.at.toISOString()}::timestamptz else ${reinforcements.recalledAt} end`,
                        returnsAt: sql`case when ${endsEarlier} then ${recall.returnsAt.toISOString()}::timestamptz else ${reinforcements.returnsAt} end`,
                    }),
                })
                .where(and(eq(reinforcements.id, id), eq(reinforcements.hostBaseId, base.id)));
        }
        if (returnedIds.length > 0) {
            await this.db
                .update(reinforcements)
                .set({ returned: true })
                .where(
                    and(
                        eq(reinforcements.senderBaseId, base.id),
                        inArray(reinforcements.id, returnedIds)
                    )
                );
        }
    }

    async lockReinforcementsOf(
        savedBases: ReadonlyArray<Pick<Base, "id" | "reinforcements">>,
        wait?: LockWait
    ): Promise<void> {
        const ids = savedBases.flatMap((base) =>
            base.reinforcements
                .filter(
                    (row) =>
                        (row.hostBaseId === base.id && row.defences.length > 0) ||
                        (row.senderBaseId === base.id && row.returned)
                )
                .map((row) => row.id)
        );
        if (ids.length > 0) {
            await withLockWait(this.db, wait, () => this.lockReinforcements(ids));
        }
    }

    /**
     * Locks the rows a save writes, by id, before it writes the first. A deployment's other end
     * may save the same rows at the same time, since neither save locks the other's base.
     */
    private async lockReinforcements(ids: ReadonlyArray<string>): Promise<void> {
        const { reinforcements } = schema;
        await this.db
            .select({ id: reinforcements.id })
            .from(reinforcements)
            .where(inArray(reinforcements.id, [...ids]))
            .orderBy(asc(reinforcements.id))
            .for("update");
    }

    /**
     * Writes the marches that changed. They are compared with the rows as they are now, not with
     * the base as it was loaded: the update of the base row just before locked it and checked its
     * version, so no one else can change them, and a base saved twice or built by hand is compared
     * right too.
     */
    private async saveMarches(base: Base) {
        const { marches } = schema;
        const saved = await this.db.select().from(marches).where(eq(marches.baseId, base.id));
        const { inserted, updated, removedIds } = rowChanges(
            saved,
            base.marches.map((march) => toMarchRow(base.id, march))
        );

        if (removedIds.length > 0) {
            await this.db.delete(marches).where(inArray(marches.id, removedIds));
        }
        for (const row of updated) {
            await this.db.update(marches).set(row).where(eq(marches.id, row.id));
        }
        if (inserted.length > 0) {
            await this.db.insert(marches).values(inserted);
        }
    }

    /** Writes the jobs that changed; see saveMarches. */
    private async saveJobs(base: Base) {
        const { queueJobs: jobs } = schema;
        const saved = await this.db.select().from(jobs).where(eq(jobs.baseId, base.id));
        const { inserted, updated, removedIds } = rowChanges(saved, toJobRows(base, saved));

        if (removedIds.length > 0) {
            await this.db.delete(jobs).where(inArray(jobs.id, removedIds));
        }
        for (const row of updated) {
            await this.db.update(jobs).set(row).where(eq(jobs.id, row.id));
        }
        if (inserted.length > 0) {
            await this.db.insert(jobs).values(inserted);
        }
    }
}
