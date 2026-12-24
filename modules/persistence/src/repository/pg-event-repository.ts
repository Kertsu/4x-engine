import {
    EventDefinitionSchema,
    type AlliancePoints,
    type AlliancePointsQuery,
    type EventDefinition,
    type EventRepository,
    type EventResult,
    type EventSchedule,
    type EventScope,
    type EventWindow,
    type LockWait,
    type PassedWindows,
    type ProgressKey,
    type RankedStanding,
    type RankingKey,
    type RankingPage,
    type RankingQuery,
    type SlotChoice,
    type TierScope,
} from "@4x-engine/core";
import {
    and,
    asc,
    eq,
    getTableColumns,
    gt,
    gte,
    inArray,
    isNull,
    lt,
    lte,
    ne,
    or,
    sql,
    sum,
    type Column,
    type SQL,
} from "drizzle-orm";

import { EVENT_WINDOW_LOCK_CLASS } from "../config/advisory-locks.js";
import type { Executor } from "../config/database.js";
import { hashJson } from "../content/json-hash.js";
import * as schema from "../schema.js";
import type { PendingSnapshots } from "../unit-of-work/pending-snapshots.js";

const {
    bases,
    eventAlliancePoints,
    eventClaims,
    eventDefinitions,
    eventFreezeCursor,
    eventPassedWindows,
    eventSettleFailures,
    eventWorldPoints,
    eventProgress,
    eventRankings,
    eventResults,
    eventSchedules,
    eventWindowDefinitions,
    eventWindows,
    eventWindowWorlds,
    matches,
} = schema;

/** A window's snapshot to take: see PgEventRepository.takeSnapshots. */
export type WantedSnapshot = { windowId: string; definition: EventDefinition };

/** The snapshot a window has, and whether it is the one that was asked for. */
export type TakenSnapshot = { definition: EventDefinition; asked: boolean };

/** The cursor's one row. */
const CURSOR_ROW = 1;

/** A window in the result of a hand-written query, which returns times as text. */
type WindowRow = {
    id: string;
    templateId: string;
    startsAt: string;
    endsAt: string;
    createdAt: string;
    claimEndsAt: string | null;
    worldIds: Array<string> | null;
};

/** The schedule a window's id names, or null for a one-off window's. */
export const scheduleIdIn = (windowId: SQL | Column) => sql`
    case when position(':' in ${windowId}) > 0 then split_part(${windowId}, ':', 1)::uuid end`;

/** The worlds a schedule's window is for; null also for a one-off window. */
const scheduleWorldIdsOf = (windowId: SQL | Column) => sql`(
    select ${eventSchedules.worldIds} from ${eventSchedules}
    where ${eventSchedules.id} = ${scheduleIdIn(windowId)}
)`;

/**
 * The worlds a window is for: only its own row, or its schedule's, keeps them. Neither changes or
 * is deleted once the window has started, so whatever else is saved of the window needs no copy.
 */
const worldIdsOf = (windowId: SQL | Column) => sql<Array<string> | null>`
    case when position(':' in ${windowId}) = 0
        then (
            select ${eventWindows.worldIds} from ${eventWindows}
            where ${eventWindows.id} = ${windowId}::uuid
        )
        else ${scheduleWorldIdsOf(windowId)}
    end`;

/** The columns of a finalised window's row, as a WindowRow. */
const resultWindow = sql`
    ${eventResults.windowId} as "id", ${eventResults.templateId} as "templateId",
    ${eventResults.startsAt} as "startsAt", ${eventResults.endsAt} as "endsAt",
    ${eventResults.createdAt} as "createdAt", ${eventResults.claimEndsAt} as "claimEndsAt",
    ${worldIdsOf(sql`${eventResults.windowId}`)} as "worldIds"`;

/**
 * A scheduled window as its bases' rows keep it: the one that ends last, should servers with
 * different packs have saved the first points at the same moment.
 */
const progressWindow = (windowId: SQL) => sql`
    select ${eventProgress.windowTemplateId} as template_id,
        ${eventProgress.windowStartsAt} as starts_at, ${eventProgress.windowEndsAt} as ends_at,
        ${eventProgress.windowCreatedAt} as created_at
    from ${eventProgress}
    where ${eventProgress.windowId} = ${windowId} and ${eventProgress.windowEndsAt} is not null
    order by ${eventProgress.windowEndsAt} desc
    limit 1`;

/** Whether a row's world is one of `worldIds`, found by index; with null every one is. */
const inWorlds = (worldId: Column, worldIds: Array<string> | null) =>
    worldIds === null
        ? sql`true`
        : sql`${worldId} = any(${sql.param(worldIds)}::${sql.raw(worldId.getSQLType())}[])`;

/**
 * What bases have saved in a window, per base, alliance or world with points: those of `worldIds`,
 * or with null those of every world.
 */
const liveStandings = {
    personal: (windowId: string, worldIds: Array<string> | null) => sql`
        select ${eventProgress.worldId}::text as world_id, ${eventProgress.baseId}::text as id,
            ${eventProgress.points} as points, ${eventProgress.reachedAt} as reached_at
        from ${eventProgress}
        where ${eventProgress.windowId} = ${windowId} and ${eventProgress.points} > 0
            and ${inWorlds(eventProgress.worldId, worldIds)}`,
    alliance: (windowId: string, worldIds: Array<string> | null) => sql`
        select ${eventAlliancePoints.worldId}::text as world_id,
            ${eventAlliancePoints.allianceId}::text as id,
            sum(${eventAlliancePoints.points})::bigint as points,
            max(${eventAlliancePoints.reachedAt}) as reached_at
        from ${eventAlliancePoints}
        where ${eventAlliancePoints.windowId} = ${windowId} and ${eventAlliancePoints.points} > 0
            and ${inWorlds(eventAlliancePoints.worldId, worldIds)}
        group by ${eventAlliancePoints.worldId}, ${eventAlliancePoints.allianceId}`,
    world: (windowId: string, worldIds: Array<string> | null) => sql`
        select ${eventWorldPoints.worldId} as world_id, ${eventWorldPoints.worldId} as id,
            sum(${eventWorldPoints.points})::bigint as points,
            max(${eventWorldPoints.reachedAt}) as reached_at
        from ${eventWorldPoints}
        where ${eventWorldPoints.windowId} = ${windowId} and ${eventWorldPoints.points} > 0
            and ${inWorlds(eventWorldPoints.worldId, worldIds)}
        group by ${eventWorldPoints.worldId}`,
};

/**
 * The standings with their ranks, all together or each world's by themselves; see core's
 * RankedStanding for the order.
 */
const ranked = (standings: SQL, { perWorld }: { perWorld: boolean }) => sql`
    select world_id, row_number() over (
        ${perWorld ? sql`partition by world_id` : sql``}
        order by points desc, reached_at asc nulls last, id collate "C"
    )::integer as rank, id, points, reached_at
    from (${standings}) as standings`;

/** The live ranking `key` names. */
const liveRanking = (window: RankingQuery["window"], key: RankingKey) =>
    ranked(
        key.scope === "world"
            ? liveStandings.world(window.id, window.worldIds)
            : liveStandings[key.scope](window.id, [key.worldId]),
        { perWorld: false }
    );

/** The frozen ranking `key` names. */
const frozenRanking = (windowId: string, key: RankingKey) => sql`
    select ${eventRankings.rank} as rank, ${eventRankings.id} as id,
        ${eventRankings.points} as points, ${eventRankings.reachedAt} as reached_at
    from ${eventRankings}
    where ${eventRankings.windowId} = ${windowId} and ${eventRankings.scope} = ${key.scope}
        and ${key.scope === "world" ? sql`true` : eq(eventRankings.worldId, key.worldId)}`;

/** A rank of a window that closed leaderboards leave for deletion; see deleteRanks. */
const unneededRank = (windowId: string) => sql`
    ${eventRankings.windowId} = ${windowId} and (
        ${eventRankings.scope} = 'personal'
        or ${eventRankings.scope} = 'world' and not exists (
            select 1 from ${matches}
            where ${matches.windowIds} @> to_jsonb(${eventRankings.windowId})
        )
    )`;

const toWindow = ({ claimEndsAt, ...row }: WindowRow): EventWindow => ({
    id: row.id,
    templateId: row.templateId,
    startsAt: new Date(row.startsAt),
    endsAt: new Date(row.endsAt),
    createdAt: new Date(row.createdAt),
    worldIds: row.worldIds,
    ...(claimEndsAt !== null && { claimEndsAt: new Date(claimEndsAt) }),
});

/** A result's row with its window's worlds, for toResult. */
const resultColumns = {
    ...getTableColumns(eventResults),
    worldIds: worldIdsOf(eventResults.windowId),
};

const toResult = (
    row: typeof eventResults.$inferSelect & Pick<EventWindow, "worldIds">
): EventResult => ({
    window: {
        id: row.windowId,
        templateId: row.templateId,
        startsAt: row.startsAt,
        endsAt: row.endsAt,
        createdAt: row.createdAt,
        worldIds: row.worldIds,
        claimEndsAt: row.claimEndsAt,
    },
    finalizedAt: row.finalizedAt,
    hasRankings: row.rankings === "kept",
});

/** Compares by the text `keyOf` gives, code unit by code unit, the same on every server. */
function byText<T>(keyOf: (value: T) => string): (left: T, right: T) => number {
    return (left, right) => (keyOf(left) < keyOf(right) ? -1 : keyOf(left) > keyOf(right) ? 1 : 0);
}

/** Event windows and schedules; base progress is stored by PgBaseRepository. */
export class PgEventRepository implements EventRepository {
    constructor(
        private readonly db: Executor,
        /** Takes the snapshots that saves of bases need, when the unit of work ends. */
        private readonly snapshots: PendingSnapshots
    ) {}

    async insertWindow(window: EventWindow): Promise<void> {
        await this.db.insert(schema.eventWindows).values(window);
        if (window.worldIds !== null) {
            const { id: windowId, endsAt } = window;
            await this.db
                .insert(eventWindowWorlds)
                .values(window.worldIds.map((worldId) => ({ windowId, worldId, endsAt })));
        }
    }

    async windowsByIds(ids: Array<string>): Promise<Array<EventWindow>> {
        if (ids.length === 0) {
            return [];
        }

        return this.withSnapshots(
            await this.db.select().from(eventWindows).where(inArray(eventWindows.id, ids))
        );
    }

    async windows(): Promise<Array<EventWindow>> {
        return this.withSnapshots(
            await this.db
                .select()
                .from(schema.eventWindows)
                .orderBy(asc(schema.eventWindows.startsAt), asc(schema.eventWindows.id))
        );
    }

    async windowsEndingAfter(after: Date, worldId?: string): Promise<Array<EventWindow>> {
        return this.withSnapshots(
            worldId === undefined
                ? await this.selectWindows(gt(eventWindows.endsAt, after))
                : await this.windowsForWorld(worldId, after)
        );
    }

    /**
     * The windows for the world that end after `after`, and those among `alsoIds`, soonest start
     * first and without snapshots. Every part is found by index, so neither past windows nor those
     * for other worlds are read.
     */
    windowsForWorld(
        worldId: string,
        after: Date,
        alsoIds: Array<string> = []
    ): Promise<Array<EventWindow>> {
        const ownIds = this.db
            .select({ windowId: eventWindowWorlds.windowId })
            .from(eventWindowWorlds)
            .where(
                and(eq(eventWindowWorlds.worldId, worldId), gt(eventWindowWorlds.endsAt, after))
            );

        return this.selectWindows(
            or(
                and(isNull(eventWindows.worldIds), gt(eventWindows.endsAt, after)),
                sql`${eventWindows.id} = any(array(${ownIds}))`,
                alsoIds.length > 0 ? inArray(eventWindows.id, alsoIds) : undefined
            )
        );
    }

    private selectWindows(condition: SQL | undefined): Promise<Array<EventWindow>> {
        return this.db
            .select()
            .from(eventWindows)
            .where(condition)
            .orderBy(asc(eventWindows.startsAt), asc(eventWindows.id));
    }

    async windowsEndingBetween(after: Date, upTo: Date): Promise<Array<EventWindow>> {
        return this.withSnapshots(
            await this.db
                .select()
                .from(eventWindows)
                .where(and(gt(eventWindows.endsAt, after), lte(eventWindows.endsAt, upTo)))
        );
    }

    async deleteWindow(id: string): Promise<void> {
        await this.db.delete(schema.eventWindows).where(eq(schema.eventWindows.id, id));
    }

    async insertSchedule(schedule: EventSchedule): Promise<void> {
        const { choices: _choices, ...row } = schedule;
        await this.db.insert(schema.eventSchedules).values(row);
    }

    async findSchedule(id: string): Promise<EventSchedule | null> {
        const [row] = await this.db
            .select()
            .from(schema.eventSchedules)
            .where(eq(schema.eventSchedules.id, id));

        return row ? { ...row, choices: (await this.choicesOf([row.id])).get(row.id) ?? [] } : null;
    }

    async schedules(worldId?: string): Promise<Array<EventSchedule>> {
        const rows = await this.db
            .select()
            .from(schema.eventSchedules)
            .where(
                worldId === undefined
                    ? undefined
                    : or(
                          isNull(eventSchedules.worldIds),
                          sql`${worldId}::uuid = any(${eventSchedules.worldIds})`
                      )
            )
            .orderBy(asc(schema.eventSchedules.anchorAt), asc(schema.eventSchedules.id));

        const choices = await this.choicesOf(rows.map((row) => row.id));

        return rows.map((row) => ({ ...row, choices: choices.get(row.id) ?? [] }));
    }

    async insertChoice(scheduleId: string, choice: SlotChoice): Promise<void> {
        await this.db
            .insert(schema.eventSlotChoices)
            .values({ scheduleId, ...choice })
            .onConflictDoUpdate({
                target: [
                    schema.eventSlotChoices.scheduleId,
                    schema.eventSlotChoices.offsetSeconds,
                    schema.eventSlotChoices.chosenAt,
                ],
                set: { templateId: choice.templateId },
            });
    }

    async updateSchedule(schedule: EventSchedule): Promise<void> {
        await this.db
            .update(schema.eventSchedules)
            .set({ untilAt: schedule.untilAt })
            .where(eq(schema.eventSchedules.id, schedule.id));
    }

    async deleteSchedule(id: string): Promise<void> {
        await this.db.delete(schema.eventSchedules).where(eq(schema.eventSchedules.id, id));
    }

    /** The schedules' choices by schedule id, oldest first. */
    private async choicesOf(scheduleIds: Array<string>): Promise<Map<string, Array<SlotChoice>>> {
        const byScheduleId = new Map<string, Array<SlotChoice>>();
        if (scheduleIds.length === 0) {
            return byScheduleId;
        }

        const rows = await this.db
            .select()
            .from(schema.eventSlotChoices)
            .where(inArray(schema.eventSlotChoices.scheduleId, scheduleIds))
            .orderBy(asc(schema.eventSlotChoices.chosenAt));
        for (const { scheduleId, ...choice } of rows) {
            byScheduleId.set(scheduleId, [...(byScheduleId.get(scheduleId) ?? []), choice]);
        }

        return byScheduleId;
    }

    async savedWindows(ids: Array<string>): Promise<Array<EventWindow>> {
        if (ids.length === 0) {
            return [];
        }

        const { rows } = await this.db.execute<WindowRow>(sql`
            select ${resultWindow} from ${eventResults}
            where ${eventResults.windowId} = any(${sql.param(ids)}::text[])
            union all
            select wanted.id, saved.template_id, saved.starts_at, saved.ends_at, saved.created_at,
                null, ${worldIdsOf(sql`wanted.id`)}
            from unnest(${sql.param(ids)}::text[]) as wanted(id)
            cross join lateral (${progressWindow(sql`wanted.id`)}) as saved
            where not exists (
                select 1 from ${eventResults} where ${eventResults.windowId} = wanted.id
            )
        `);

        return this.withSnapshots(rows.map(toWindow));
    }

    limitSnapshotWait(wait: LockWait): void {
        this.snapshots.limitWait(wait);
    }

    async takeSnapshot(windowId: string, definition: EventDefinition): Promise<EventDefinition> {
        const taken = await this.takeSnapshots([{ windowId, definition }]);

        return taken.get(windowId)!.definition;
    }

    /**
     * Takes the snapshot of each window that has none, and returns the one each has. A window
     * another transaction is taking one of meanwhile waits for it, and gets that one. Definitions
     * go in by hash and windows by id, so two calls never wait for each other in turn.
     */
    async takeSnapshots(wanted: Array<WantedSnapshot>): Promise<Map<string, TakenSnapshot>> {
        if (wanted.length === 0) {
            return new Map();
        }

        const asked = new Map(
            wanted.map(({ windowId, definition }) => {
                // As the stored row reads back: JSON, which leaves out what is undefined.
                const json = EventDefinitionSchema.parse(JSON.parse(JSON.stringify(definition)));
                return [windowId, { hash: hashJson(json), definition: json }];
            })
        );
        const definitions = new Map([...asked.values()].map((entry) => [entry.hash, entry]));
        await this.db
            .insert(eventDefinitions)
            .values([...definitions.values()].toSorted(byText((entry) => entry.hash)))
            .onConflictDoNothing();
        await this.db
            .insert(eventWindowDefinitions)
            .values(
                [...asked.entries()]
                    .map(([windowId, { hash }]) => ({ windowId, definitionHash: hash }))
                    .toSorted(byText((entry) => entry.windowId))
            )
            .onConflictDoNothing();

        const stored = await this.snapshotsOf([...asked.keys()]);
        return new Map(
            [...asked.entries()].map(([windowId, { hash }]) => {
                const snapshot = stored.get(windowId)!;
                return [
                    windowId,
                    { definition: snapshot.definition, asked: snapshot.hash === hash },
                ];
            })
        );
    }

    /** The windows, each with its snapshot if it has one, read in one query by id. */
    async withSnapshots<Window extends EventWindow>(
        windows: Array<Window>
    ): Promise<Array<Window>> {
        const ids = windows.filter((window) => !window.snapshot?.saved).map(({ id }) => id);
        if (ids.length === 0) {
            return windows;
        }

        const snapshots = await this.snapshotsOf([...new Set(ids)]);
        return windows.map((window) => {
            const snapshot = window.snapshot?.saved ? undefined : snapshots.get(window.id);
            return snapshot
                ? { ...window, snapshot: { definition: snapshot.definition, saved: true } }
                : window;
        });
    }

    /** The windows' snapshots, with their hashes, by window id. */
    private async snapshotsOf(
        windowIds: Array<string>
    ): Promise<Map<string, { hash: string; definition: EventDefinition }>> {
        const rows = await this.db
            .select({
                windowId: eventWindowDefinitions.windowId,
                hash: eventDefinitions.hash,
                definition: eventDefinitions.definition,
            })
            .from(eventWindowDefinitions)
            .innerJoin(
                eventDefinitions,
                eq(eventDefinitions.hash, eventWindowDefinitions.definitionHash)
            )
            .where(inArray(eventWindowDefinitions.windowId, windowIds));

        // Parsed, so that a field added to definitions later gets its default.
        return new Map(
            rows.map(({ windowId, hash, definition }) => [
                windowId,
                { hash, definition: EventDefinitionSchema.parse(definition) },
            ])
        );
    }

    async alliancePoints({
        allianceIds,
        endedSince,
        claimableSince,
        exceptBaseId,
    }: AlliancePointsQuery): Promise<Array<AlliancePoints>> {
        if (allianceIds.length === 0) {
            return [];
        }

        // A one-off window is in event_windows; a scheduled one only on progress rows.
        const { rows } = await this.db.execute<
            WindowRow & { allianceId: string; points: string; final: boolean }
        >(sql`
            with live as (
                select ${eventAlliancePoints.windowId} as window_id,
                    ${eventAlliancePoints.allianceId} as alliance_id,
                    sum(${eventAlliancePoints.points}) as points
                from ${eventAlliancePoints}
                where ${eventAlliancePoints.allianceId} = any(${sql.param(allianceIds)}::uuid[])
                    and ${eventAlliancePoints.windowEndsAt} >= ${endedSince.toISOString()}
                    and ${eventAlliancePoints.baseId} <> ${exceptBaseId}
                    -- A window's result ends with it, so only the recent results can match:
                    -- Postgres finds those by index instead of reading them all.
                    and not exists (
                        select 1 from ${eventResults}
                        where ${eventResults.windowId} = ${eventAlliancePoints.windowId}
                            and ${eventResults.endsAt} >= ${endedSince.toISOString()}
                    )
                group by ${eventAlliancePoints.windowId}, ${eventAlliancePoints.allianceId}
            )
            select ${resultWindow}, ${eventRankings.id} as "allianceId",
                ${eventRankings.points} as "points", true as "final"
            from ${eventRankings}
            join ${eventResults} on ${eventResults.windowId} = ${eventRankings.windowId}
            where ${eventRankings.scope} = 'alliance'
                and ${eventRankings.id} = any(${sql.param(allianceIds)}::text[])
                and ${eventRankings.claimEndsAt} >= ${claimableSince.toISOString()}
            union all
            select live.window_id,
                coalesce(one_off.template_id, scheduled.template_id),
                coalesce(one_off.starts_at, scheduled.starts_at),
                coalesce(one_off.ends_at, scheduled.ends_at),
                coalesce(one_off.created_at, scheduled.created_at),
                null, coalesce(one_off.world_ids, ${scheduleWorldIdsOf(sql`live.window_id`)}),
                live.alliance_id::text, live.points, false
            from live
            -- Looked up by id for each of the few live windows, never by reading them all.
            left join lateral (
                select ${eventWindows.templateId} as template_id,
                    ${eventWindows.startsAt} as starts_at, ${eventWindows.endsAt} as ends_at,
                    ${eventWindows.createdAt} as created_at,
                    ${eventWindows.worldIds} as world_ids
                from ${eventWindows}
                where ${eventWindows.id} = case
                    when position(':' in live.window_id) = 0 then live.window_id::uuid
                end
                limit 1
            ) as one_off on true
            left join lateral (${progressWindow(sql`live.window_id`)}) as scheduled on true
        `);

        const windows = await this.withSnapshots(
            rows.map(({ allianceId: _allianceId, points: _points, final: _final, ...window }) =>
                toWindow(window)
            )
        );
        return rows.map(({ allianceId, points, final }, index) => ({
            window: windows[index],
            allianceId,
            points: Number(points),
            final,
        }));
    }

    async alliancePointsInWindow(
        windowId: string,
        alliance: { id: string; worldId: string },
        exceptBaseId: string
    ): Promise<number> {
        const given = schema.eventAlliancePoints;
        const [standing] = await this.db
            .select({ points: sum(given.points) })
            .from(given)
            .where(
                and(
                    eq(given.windowId, windowId),
                    // Not needed to tell the points apart, but it comes first in the index.
                    eq(given.worldId, alliance.worldId),
                    eq(given.allianceId, alliance.id),
                    ne(given.baseId, exceptBaseId)
                )
            );
        return Number(standing.points);
    }

    async allianceTierClaimants(windowId: string, allianceId: string): Promise<Array<string>> {
        const claims = schema.eventClaims;
        const rows = await this.db
            .select({ baseId: claims.baseId })
            .from(claims)
            .where(and(eq(claims.windowId, windowId), eq(claims.allianceId, allianceId)))
            .groupBy(claims.baseId);
        return rows.map(({ baseId }) => baseId);
    }

    async ranking({
        window,
        final,
        after,
        limit,
        ownId = null,
        ...key
    }: RankingQuery): Promise<RankingPage> {
        const entries = final ? frozenRanking(window.id, key) : liveRanking(window, key);
        const isAfter = after
            ? sql`points < ${after.points} or points = ${after.points} and (
                coalesce(reached_at, 'infinity'), id collate "C"
            ) > (
                coalesce(${after.reachedAt?.toISOString() ?? null}::timestamptz, 'infinity'),
                ${after.id}::text
            )`
            : sql`true`;

        // One query, so the caller's own entry is from the same ranking as the page. A frozen
        // ranking is read by index; a live one is worked out once.
        const { rows } = await this.db.execute<{
            own: boolean;
            rank: number;
            id: string;
            points: string;
            reachedAt: string | null;
        }>(sql`
            with ranking as ${final ? sql`not materialized` : sql`materialized`} (${entries})
            select false as "own", page.rank as "rank", page.id as "id", page.points as "points",
                page.reached_at as "reachedAt"
            from (
                select * from ranking where ${isAfter} order by rank limit ${limit ?? null}
            ) as page
            union all
            select true, rank, id, points, reached_at from ranking where id = ${ownId}
            order by "own", "rank"
        `);

        const standings = rows.map(({ own, rank, id, points, reachedAt }) => ({
            own,
            entry: {
                rank,
                id,
                points: Number(points),
                reachedAt: reachedAt === null ? null : new Date(reachedAt),
            },
        }));
        const own = standings.find((standing) => standing.own)?.entry;

        return {
            entries: standings.filter((standing) => !standing.own).map(({ entry }) => entry),
            own: own ? { rank: own.rank, id: own.id, points: own.points } : null,
        };
    }

    async frozenPlaces(
        windowId: string,
        scope: TierScope,
        lastRank: number
    ): Promise<Array<RankedStanding>> {
        return this.db
            .select({
                rank: eventRankings.rank,
                id: eventRankings.id,
                points: eventRankings.points,
            })
            .from(eventRankings)
            .where(
                and(
                    eq(eventRankings.windowId, windowId),
                    eq(eventRankings.scope, scope),
                    lte(eventRankings.rank, lastRank)
                )
            )
            .orderBy(asc(eventRankings.rank), asc(eventRankings.worldId));
    }

    async findResult(windowId: string): Promise<EventResult | null> {
        const [row] = await this.db
            .select(resultColumns)
            .from(eventResults)
            .where(eq(eventResults.windowId, windowId));

        if (!row) {
            return null;
        }

        const result = toResult(row);
        const [window] = await this.withSnapshots([result.window]);
        return { ...result, window };
    }

    async finalizedWindowIds(windowIds: Array<string>): Promise<Array<string>> {
        if (windowIds.length === 0) {
            return [];
        }

        const rows = await this.db
            .select({ windowId: eventResults.windowId })
            .from(eventResults)
            .where(inArray(eventResults.windowId, windowIds));

        return rows.map((row) => row.windowId);
    }

    async lockWindows(windowIds: Array<string>): Promise<void> {
        // One window at a time in the order of their keys, so two lockers never wait in a circle.
        const { rows } = await this.db.execute<{ key: number }>(sql`
            select distinct hashtext(id) as "key" from unnest(${sql.param(windowIds)}::text[]) as id
            order by 1
        `);
        for (const { key } of rows) {
            await this.db.execute(
                sql`select pg_advisory_xact_lock(${EVENT_WINDOW_LOCK_CLASS}, ${key})`
            );
        }
    }

    async finalize(window: Required<Omit<EventWindow, "snapshot">>, at: Date): Promise<boolean> {
        const {
            id: windowId,
            templateId,
            startsAt,
            endsAt,
            createdAt,
            claimEndsAt,
            worldIds,
        } = window;
        const saved = await this.db
            .insert(eventResults)
            .values({
                windowId,
                templateId,
                startsAt,
                endsAt,
                createdAt,
                claimEndsAt,
                finalizedAt: at,
            })
            .onConflictDoNothing()
            .returning({ windowId: eventResults.windowId });
        if (saved.length === 0) {
            return false;
        }

        const rankingOf = (scope: EventScope, ranking: SQL) => sql`
            select ${windowId}, ${scope}, world_id, rank, id, points, reached_at,
                ${window.claimEndsAt.toISOString()}::timestamptz
            from (${ranking}) as ranking`;
        await this.db.execute(sql`
            insert into ${eventRankings}
                (window_id, scope, world_id, rank, id, points, reached_at, claim_ends_at)
            ${sql.join(
                [
                    rankingOf(
                        "personal",
                        ranked(liveStandings.personal(windowId, worldIds), { perWorld: true })
                    ),
                    rankingOf(
                        "alliance",
                        ranked(liveStandings.alliance(windowId, worldIds), { perWorld: true })
                    ),
                    rankingOf(
                        "world",
                        ranked(liveStandings.world(windowId, worldIds), { perWorld: false })
                    ),
                ],
                sql` union all `
            )}
        `);

        return true;
    }

    async unfrozenWindows(): Promise<Array<{ windowId: string; savedEndsAt: Date | null }>> {
        // Walks the window index from one window to the next instead of reading its rows, so it
        // reads one entry per window that has progress, and then looks each one's result up.
        const { rows } = await this.db.execute<{ windowId: string; savedEndsAt: string | null }>(
            sql`
            with recursive scored(window_id) as (
                (select ${eventProgress.windowId} from ${eventProgress}
                    order by ${eventProgress.windowId} limit 1)
                union all
                select (
                    select ${eventProgress.windowId} from ${eventProgress}
                    where ${eventProgress.windowId} > scored.window_id
                    order by ${eventProgress.windowId} limit 1
                ) from scored where scored.window_id is not null
            ), wanted(window_id) as (
                select window_id from scored where window_id is not null
                union
                select jsonb_array_elements_text(${matches.windowIds}) from ${matches}
            )
            select wanted.window_id as "windowId", (
                select max(${eventProgress.windowEndsAt}) from ${eventProgress}
                where ${eventProgress.windowId} = wanted.window_id
            ) as "savedEndsAt"
            from wanted
            where not exists (
                select 1 from ${eventResults} where ${eventResults.windowId} = wanted.window_id
            )
        `
        );

        return rows.map(({ windowId, savedEndsAt }) => ({
            windowId,
            savedEndsAt: savedEndsAt === null ? null : new Date(savedEndsAt),
        }));
    }

    async frozenThrough(): Promise<Date | null> {
        const [row] = await this.db.select().from(eventFreezeCursor);

        return row?.frozenThrough ?? null;
    }

    async advanceFrozenThrough(to: Date): Promise<void> {
        await this.db
            .insert(eventFreezeCursor)
            .values({ id: CURSOR_ROW, frozenThrough: to })
            .onConflictDoUpdate({
                target: eventFreezeCursor.id,
                set: {
                    frozenThrough: sql`greatest(${eventFreezeCursor.frozenThrough}, excluded.frozen_through)`,
                },
            });
    }

    async passedWindows(): Promise<Array<PassedWindows>> {
        const rows = await this.db
            .select()
            .from(eventPassedWindows)
            .orderBy(asc(eventPassedWindows.since), asc(eventPassedWindows.sourceId));

        return rows.map(({ kind, sourceId, since, through }) => ({
            kind,
            id: sourceId,
            since,
            through,
        }));
    }

    async passedSince(): Promise<Date | null> {
        const [row] = await this.db
            .select({ since: sql<string | null>`min(${eventPassedWindows.since})` })
            .from(eventPassedWindows);

        return row?.since ? new Date(row.since) : null;
    }

    async notePassed(passed: Array<PassedWindows>): Promise<void> {
        if (passed.length === 0) {
            return;
        }

        await this.db
            .insert(eventPassedWindows)
            .values(
                passed.map(({ kind, id, since, through }) => ({
                    kind,
                    sourceId: id,
                    since,
                    through,
                }))
            )
            .onConflictDoUpdate({
                target: [eventPassedWindows.kind, eventPassedWindows.sourceId],
                set: {
                    since: sql`least(${eventPassedWindows.since}, excluded.since)`,
                    through: sql`greatest(${eventPassedWindows.through}, excluded.through)`,
                },
            });
    }

    async notePassedLookedAt(passed: PassedWindows, lookedThrough: Date): Promise<void> {
        const source = and(
            eq(eventPassedWindows.kind, passed.kind),
            eq(eventPassedWindows.sourceId, passed.id)
        );
        // A server that passed more of them since may have moved `since` back; what it added is
        // left for a later look.
        const unchanged = and(source, eq(eventPassedWindows.since, passed.since));
        const removed = await this.db
            .delete(eventPassedWindows)
            .where(and(unchanged, lte(eventPassedWindows.through, lookedThrough)))
            .returning({ id: eventPassedWindows.sourceId });
        if (removed.length === 0) {
            await this.db
                .update(eventPassedWindows)
                .set({ since: lookedThrough })
                .where(and(unchanged, gt(eventPassedWindows.through, lookedThrough)));
        }
    }

    async settleFailures(windowId: string): Promise<Map<string, Date>> {
        const rows = await this.db
            .select()
            .from(eventSettleFailures)
            .where(eq(eventSettleFailures.windowId, windowId));

        return new Map(rows.map(({ baseId, failedSince }) => [baseId, failedSince]));
    }

    async recordSettleFailure(windowId: string, baseId: string, at: Date): Promise<boolean> {
        const recorded = await this.db
            .insert(eventSettleFailures)
            .values({ windowId, baseId, failedSince: at })
            .onConflictDoNothing()
            .returning({ baseId: eventSettleFailures.baseId });

        return recorded.length > 0;
    }

    async clearSettleFailures(windowId: string, baseIds?: Array<string>): Promise<void> {
        if (baseIds?.length === 0) {
            return;
        }

        await this.db
            .delete(eventSettleFailures)
            .where(
                and(
                    eq(eventSettleFailures.windowId, windowId),
                    baseIds && inArray(eventSettleFailures.baseId, baseIds)
                )
            );
    }

    finishedProgress(before: Date, limit: number): Promise<Array<ProgressKey>> {
        return this.db
            .select({ baseId: eventProgress.baseId, windowId: eventProgress.windowId })
            .from(eventProgress)
            .innerJoin(eventResults, eq(eventResults.windowId, eventProgress.windowId))
            .innerJoin(bases, eq(bases.id, eventProgress.baseId))
            .where(
                and(
                    // As in the partial index.
                    sql`${eventProgress.delivered}`,
                    lt(eventResults.claimEndsAt, before),
                    gte(bases.resourcesAt, eventResults.claimEndsAt)
                )
            )
            .limit(limit);
    }

    async deleteProgress(keys: Array<ProgressKey>): Promise<number> {
        const baseIds = sql.param(keys.map((key) => key.baseId));
        const windowIds = sql.param(keys.map((key) => key.windowId));
        let removedCount = 0;
        for (const table of [eventAlliancePoints, eventWorldPoints, eventClaims, eventProgress]) {
            const { rowCount } = await this.db.execute(sql`
                delete from ${table}
                using unnest(${baseIds}::uuid[], ${windowIds}::text[]) as gone(base_id, window_id)
                where ${table.baseId} = gone.base_id and ${table.windowId} = gone.window_id
            `);
            removedCount = rowCount ?? 0;
        }

        return removedCount;
    }

    async resultsWithRankings(endedBy: Date): Promise<Array<EventResult>> {
        const rows = await this.db
            .select(resultColumns)
            .from(eventResults)
            .where(and(eq(eventResults.rankings, "kept"), lte(eventResults.endsAt, endedBy)));

        return rows.map(toResult);
    }

    async closeRankings(windowIds: Array<string>): Promise<void> {
        await this.db
            .update(eventResults)
            .set({ rankings: "deleting" })
            .where(
                and(inArray(eventResults.windowId, windowIds), eq(eventResults.rankings, "kept"))
            );
    }

    async closedRankingIds(): Promise<Array<string>> {
        const rows = await this.db
            .select({ windowId: eventResults.windowId })
            .from(eventResults)
            .where(eq(eventResults.rankings, "deleting"))
            .orderBy(asc(eventResults.endsAt));

        return rows.map((row) => row.windowId);
    }

    async deleteRanks(windowId: string, limit: number): Promise<number> {
        // Skips the ranks another server is deleting, so the two don't wait for each other.
        const { rowCount } = await this.db.execute(sql`
            delete from ${eventRankings} where ctid = any(array(
                select ctid from ${eventRankings} where ${unneededRank(windowId)}
                limit ${limit} for update skip locked
            ))
        `);
        const removedCount = rowCount ?? 0;

        if (removedCount < limit) {
            await this.db.execute(sql`
                update ${eventResults} set rankings = 'deleted'
                where ${eventResults.windowId} = ${windowId} and not exists (
                    select 1 from ${eventRankings} where ${unneededRank(windowId)}
                )
            `);
        }

        return removedCount;
    }
}
