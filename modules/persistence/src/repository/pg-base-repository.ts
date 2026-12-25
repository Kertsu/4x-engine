import {
    BaseBlockTaken,
    BaseErrors,
    CommonErrors,
    ProfileErrors,
    type AnchorRange,
    type Base,
    type BaseIdentity,
    type BasePosition,
    type BaseRepository,
    type BaseSaveOptions,
    type GrantParts,
    type LockWait,
    type NodePoint,
    type OwnedCommander,
    type ProfileIdentity,
    type ProfileMoment,
    scheduleIdOf,
    type Tile,
    type TransferIntake,
    type TransferReceiver,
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
    getTableColumns,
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
    type SavedBaseRow,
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
import { commandersColumn, fromCommandersColumn } from "./commander-columns.js";
import { grantColumns, withGrantStates } from "./grant-columns.js";
import { ANALYTICS_OFF, PgAnalyticsRepository } from "./pg-analytics-repository.js";
import { PgEventRepository, scheduleIdIn } from "./pg-event-repository.js";
import { reinforcementsForBase } from "./pg-reinforcement-repository.js";
import { PgReportRepository } from "./pg-report-repository.js";
import { allianceTagColumn, profileColumns } from "./profile-columns.js";

/** Two bases may not share a tile of one map; see the bases table. */
const POSITION_CONSTRAINT = "bases_position_key";

/** The exact sum of the power of all selected bases, on each row; see withoutTotal. */
const totalPower = sql<number>`sum(${schema.bases.power}) over ()`.mapWith(Number);

/** The rows of a select with `totalPower` as `total`, with the sum once beside them. */
function withoutTotal<Row extends { total: number }>(rows: ReadonlyArray<Row>) {
    return {
        profiles: rows.map((row) => {
            const { total: _, ...profile } = row;
            return profile;
        }),
        power: rows[0]?.total ?? 0,
    };
}

const intakeColumns = {
    transferIntakeDay: schema.bases.transferIntakeDay,
    transferIntake: schema.bases.transferIntake,
};

/** A row that selected `intakeColumns`, with the intake they hold in their place. */
function withIntake<Row extends Pick<BaseRow, keyof typeof intakeColumns>>({
    transferIntakeDay: day,
    transferIntake: received,
    ...row
}: Row) {
    return { ...row, intake: day && { day, received } };
}

/** The key of a block's lock, within BASE_BLOCK_LOCK_CLASS. */
function blockLockKey(mapWorldId: string, { x, y }: Tile): SQL {
    return sql`hashtext(${mapWorldId}::text || ' ' || ${x}::int || ' ' || ${y}::int)`;
}

/** A base's own row, with what its query reads beside it. */
type LoadedRow = { base: BaseRow; commanders: Parameters<typeof fromCommandersColumn>[0] };

/** Reached times by id, leaving out rows saved before they were kept. */
function reachedAtBy(entries: Array<[string, Date | null]>): Record<string, Date> {
    return Object.fromEntries(
        entries.flatMap(([id, reachedAt]) => (reachedAt === null ? [] : [[id, reachedAt]]))
    );
}

/**
 * Bases and the parts stored in their own tables: marches, queue jobs, commanders, and the attacks
 * on them. A save also adds the reports the base filed and the facts it recorded for analytics, and
 * writes only the marches, jobs and commanders that changed.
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

        await this.saveChildren(base, { savedCommanders: [] });
    }

    async findById(id: string): Promise<Base | null> {
        const { bases, reinforcements } = schema;
        const rows = await this.db
            .select({
                base: bases,
                commanders: commandersColumn(id),
                reinforcement: reinforcements,
            })
            .from(bases)
            .leftJoin(reinforcements, reinforcementsForBase(bases.id, bases.resourcesAt))
            .where(eq(bases.id, id))
            .orderBy(asc(reinforcements.startedAt), asc(reinforcements.id));

        return this.withChildren(
            rows[0],
            rows.flatMap(({ reinforcement }) => reinforcement ?? [])
        );
    }

    async findIdentity(id: string): Promise<BaseIdentity | null> {
        const { bases } = schema;
        const [identity] = await this.db
            .select({
                id: bases.id,
                accountId: bases.accountId,
                homeWorldId: bases.homeWorldId,
                mapWorldId: bases.mapWorldId,
            })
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
        shieldParts: GrantParts
    ): ReturnType<BaseRepository["findPublicProfile"]> {
        const { bases } = schema;
        const isBase = eq(bases.id, id);
        const rows = await this.db
            .select({
                id: bases.id,
                profile: profileColumns,
                vipPoints: bases.vipPoints,
                power: bases.power,
                granting: grantColumns(shieldParts, isBase),
            })
            .from(bases)
            .where(isBase);
        const [found] = withGrantStates(shieldParts, rows);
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

    async rosterByIds(ids: Array<string>): ReturnType<BaseRepository["rosterByIds"]> {
        const { bases } = schema;
        const rows = await this.db
            .select({
                id: bases.id,
                profile: profileColumns,
                vipPoints: bases.vipPoints,
                power: bases.power,
                total: totalPower,
            })
            .from(bases)
            .where(inArray(bases.id, ids));

        return withoutTotal(rows);
    }

    async rosterWithIntake(
        ids: Array<string>,
        intakeParts: GrantParts
    ): ReturnType<BaseRepository["rosterWithIntake"]> {
        const { bases } = schema;
        const isListed = inArray(bases.id, ids);
        const rows = await this.db
            .select({
                id: bases.id,
                profile: profileColumns,
                vipPoints: bases.vipPoints,
                power: bases.power,
                total: totalPower,
                ...intakeColumns,
                granting: grantColumns(intakeParts, isListed),
            })
            .from(bases)
            .where(isListed);

        return withoutTotal(withGrantStates(intakeParts, rows).map(withIntake));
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

    async deleteCommanders(baseIds: ReadonlyArray<string>): Promise<void> {
        const { baseCommanders } = schema;
        await this.db.delete(baseCommanders).where(inArray(baseCommanders.baseId, [...baseIds]));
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

        const { bases } = schema;
        const rows = await withLockWait(this.db, wait, () =>
            this.db
                .select({ id: bases.id, settledTo: bases.resourcesAt })
                .from(bases)
                // One parameter however many there are: a statement takes 65,535 at most.
                .where(sql`${bases.id} = any(${sql.param(ids)}::uuid[])`)
                .orderBy(asc(bases.id))
                .for("update")
        );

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
        const { bases } = schema;
        const [row] = await this.db
            .select({ base: bases, commanders: commandersColumn() })
            .from(bases)
            .where(eq(bases.id, id));

        if (!row) {
            return null;
        }

        const { reinforcements } = schema;
        const active = await this.db
            .select()
            .from(reinforcements)
            .where(reinforcementsForBase(id, row.base.resourcesAt))
            .orderBy(asc(reinforcements.startedAt), asc(reinforcements.id));
        return this.withChildren(row, active, includeEventWindows);
    }

    async update(base: Base, { replaceEventClaimsIn = [] }: BaseSaveOptions = {}): Promise<void> {
        const updated = await this.db
            .update(schema.bases)
            .set({ ...this.rowOf(base), version: base.version + 1 })
            .where(and(eq(schema.bases.id, base.id), eq(schema.bases.version, base.version)))
            .returning({ commanders: commandersColumn() })
            .catch((error: unknown) => {
                if (uniqueViolation(error) === schema.BASE_NAME_INDEX) {
                    throw ProfileErrors.NAME_TAKEN();
                }
                throw error;
            });

        if (updated.length === 0) {
            throw CommonErrors.CONFLICT("base was modified concurrently");
        }

        await this.saveChildren(base, {
            savedCommanders: fromCommandersColumn(updated[0].commanders),
            replaceEventClaimsIn: new Set(replaceEventClaimsIn),
        });
    }

    /** The one way to a row that `insert` and `update` write, so every save stores the power. */
    private rowOf(base: Base): SavedBaseRow {
        return toBaseRow(this.pack ? withPower(this.pack, base) : base);
    }

    async pendingSince(point: NodePoint): Promise<Date | null> {
        const { marches } = schema;
        const [row] = await this.db
            .select({ earliest: min(marches.arrivesAt) })
            .from(marches)
            .where(
                and(
                    eq(marches.worldId, point.worldId),
                    eq(marches.nodeId, point.nodeId),
                    isNull(marches.result)
                )
            );

        return row?.earliest ?? null;
    }

    async staleIds(before: Date): Promise<Array<string>> {
        const marches = schema.marches;
        const { bases, reinforcements } = schema;

        const rows = await this.db
            .select({ id: marches.baseId })
            .from(marches)
            .where(and(isNull(marches.result), lt(marches.arrivesAt, before)))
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
            );

        return rows.map((row) => row.id);
    }

    async unsettledIds(before: Date, worldIds: Array<string> | null): Promise<Array<string>> {
        const { arrivalBases, bases, marches, queueJobs: jobs } = schema;

        const rows = await this.db
            .select({ id: bases.id })
            .from(bases)
            .where(
                and(
                    lt(bases.resourcesAt, before),
                    worldIds === null ? undefined : inArray(bases.homeWorldId, worldIds),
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
        shieldParts: GrantParts,
        anchors?: AnchorRange
    ): ReturnType<BaseRepository["mapBases"]> {
        const { bases } = schema;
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
                allianceTag: allianceTagColumn,
                granting: grantColumns(shieldParts, isShown),
            })
            .from(bases)
            .where(isShown)
            .orderBy(asc(bases.x), asc(bases.y));

        return withGrantStates(shieldParts, rows);
    }

    async findReceiver(id: string, intakeParts: GrantParts): Promise<TransferReceiver | null> {
        const { bases } = schema;
        const isBase = eq(bases.id, id);
        const rows = await this.db
            .select({
                id: bases.id,
                vipPoints: bases.vipPoints,
                mapWorldId: bases.mapWorldId,
                position: { x: bases.x, y: bases.y },
                ...intakeColumns,
                granting: grantColumns(intakeParts, isBase),
            })
            .from(bases)
            .where(isBase);
        const [receiver] = withGrantStates(intakeParts, rows);
        return receiver ? withIntake(receiver) : null;
    }

    async saveIntake(id: string, { day, received }: TransferIntake): Promise<void> {
        await this.db
            .update(schema.bases)
            .set({ transferIntakeDay: day, transferIntake: received })
            .where(eq(schema.bases.id, id));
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
        found: LoadedRow | undefined,
        reinforcements: Array<ReinforcementRow>,
        includeEventWindows: Array<string> = []
    ): Promise<Base | null> {
        if (!found) {
            return null;
        }

        const { base: row, commanders } = found;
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
            commanders: fromCommandersColumn(commanders),
            marches: marches.map(fromMarchRow),
            reinforcements: reinforcements.map(fromReinforcementRow),
            reports: [],
            analytics: [],
            incoming: pendingAttacks.map(fromAttackRow),
            events: await this.loadEvents(row, includeEventWindows),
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
     * Windows that can still change for the base: those for its home world that end after its last
     * settle (facts from then on may score), and those it has points in that are not delivered yet.
     * Scheduled windows are not stored: their progress rows hold them, and settle adds the rest.
     */
    private async loadEvents(
        { id: baseId, homeWorldId, resourcesAt }: BaseRow,
        includeEventWindows: Array<string>
    ): Promise<Array<EventProgress>> {
        const { eventProgress: progress, eventSchedules: schedules } = schema;
        const events = new PgEventRepository(this.db, this.snapshots);
        const own = await this.db
            .select({ ...getTableColumns(progress), worldIds: schedules.worldIds })
            .from(progress)
            .leftJoin(schedules, eq(schedules.id, scheduleIdIn(progress.windowId)))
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
        const oneOff = await events.windowsForWorld(homeWorldId, resourcesAt, ownOneOffIds);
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
                        worldIds: row.worldIds,
                    },
                    points: row.points,
                    reachedAt: row.reachedAt,
                    delivered: row.delivered,
                })),
        ];
        if (rows.length === 0) {
            return [];
        }

        const snapshotted = await events.withSnapshots(rows.map((row) => row.window));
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
                    worldId: base.homeWorldId,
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
                        // An alliance only has members of its own world.
                        worldId: base.homeWorldId,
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

    private async saveChildren(
        base: Base,
        {
            savedCommanders,
            replaceEventClaimsIn = new Set(),
        }: {
            /** Those in the database, as the write of the base's row found them. */
            savedCommanders: ReadonlyArray<OwnedCommander>;
            replaceEventClaimsIn?: ReadonlySet<string>;
        }
    ) {
        await this.saveReinforcements(base);
        await this.saveMarches(base);
        await new PgReportRepository(this.db).add(
            base.reports.map((report) => ({ baseId: base.id, report }))
        );
        await this.saveJobs(base);
        await this.saveCommanders(base, savedCommanders);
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
     * The host stores each deployment's fights, and a wipe-out as its end unless it was recalled
     * earlier; the sender stores its returns. A landing saves both sides, and only the host's save
     * writes the row for it.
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

    /**
     * Writes the commanders that are new, or whose experience or stars changed, in one query. None
     * is ever deleted here, so a base built without them loses none (see deleteCommanders). The
     * update of the base's row read `saved` under the base's lock, so this needs no query to compare
     * with.
     */
    private async saveCommanders(base: Base, saved: ReadonlyArray<OwnedCommander>) {
        const { baseCommanders } = schema;
        const savedById = new Map(saved.map((owned) => [owned.commanderId, owned]));
        const written = base.commanders.filter(({ commanderId, xp, stars }) => {
            const before = savedById.get(commanderId);
            return before?.xp !== xp || before.stars !== stars;
        });

        if (written.length > 0) {
            await this.db
                .insert(baseCommanders)
                .values(written.map((owned) => ({ baseId: base.id, ...owned })))
                .onConflictDoUpdate({
                    target: [baseCommanders.baseId, baseCommanders.commanderId],
                    set: { xp: sql`excluded.xp`, stars: sql`excluded.stars` },
                });
        }
    }
}
