import { compareDates } from "../shared/time.js";

/** A point on one world's map, such as a spawn or a node: each world's map has its own. */
export type MapPoint = {
    worldId: string;
    /**
     * Unique among the map's points of every type, so a spawn and a node with the same id are two
     * points: `spawn:<id>`, `node:<id>`.
     */
    pointId: string;
};

/**
 * Where bases are involved: the bases themselves, and the places their troops are at, such as a
 * node they hold (a map point) or an ally's base they are stationed at (a base). An arrival at one
 * of those places involves them too, so it comes first if it is earlier.
 */
export type Involvement = {
    baseIds: ReadonlyArray<string>;
    points: ReadonlyArray<MapPoint>;
};

/** Both, each base and point once, bases ascending and points by world and id. */
export function mergeInvolvement(...parts: ReadonlyArray<Partial<Involvement>>): Involvement {
    const points = new Map<string, MapPoint>();
    for (const point of parts.flatMap((part) => part.points ?? [])) {
        points.set(`${point.worldId}/${point.pointId}`, point);
    }

    return {
        baseIds: [...new Set(parts.flatMap((part) => part.baseIds ?? []))].toSorted(),
        points: [...points.entries()]
            .toSorted(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
            .map(([, point]) => point),
    };
}

/** Whether both name the same bases and points. */
export function sameInvolvement(left: Involvement, right: Involvement): boolean {
    const key = (involvement: Involvement) => JSON.stringify(mergeInvolvement(involvement));
    return key(left) === key(right);
}

/**
 * What happens at the same instant, first to last (decision 5 of the on-time arrivals): rallies
 * launching, gathering ending, reinforcements arriving, marches and rallies reaching a spawn or a
 * node, attacks and rallies reaching a base, transfers arriving, then scouts arriving. Arrivals of
 * one stage at one instant go by id.
 */
export const ARRIVAL_STAGES = [
    "rallyLaunch",
    "gatheringEnd",
    "reinforcement",
    "mapPoint",
    "base",
    "transfer",
    "scout",
] as const;

export type ArrivalStage = (typeof ARRIVAL_STAGES)[number];

/** Room between two stages' ranks, so a stage can go between two without renumbering saved rows. */
const RANK_STEP = 10;

/** The rank saved with an arrival of `stage`: a later stage has a higher one. */
export function stageRank(stage: ArrivalStage): number {
    return (ARRIVAL_STAGES.indexOf(stage) + 1) * RANK_STEP;
}

/**
 * A shared moment that is processed when it happens, once: one row of the scheduled list. It never
 * copies an army or a cargo; its kind keeps those in a row of its own (`detailId`).
 */
export type ScheduledArrival = {
    id: string;
    /** Which handler applies it, such as "transfer". */
    kind: string;
    /**
     * The stageRank of its stage. Saved with it, so that every server orders it the same way, also
     * one that doesn't know its kind.
     */
    rank: number;
    dueAt: Date;
    /** The bases it involves, ascending and each once. */
    baseIds: ReadonlyArray<string>;
    /** Where on a map it happens, if anywhere. */
    point: MapPoint | null;
    /** The id of the row with its details, in its kind's own table. */
    detailId: string | null;
};

/** What a kind gives to schedule an arrival; see scheduleArrival. */
export type ArrivalPlan = Omit<ScheduledArrival, "rank" | "baseIds"> & {
    stage: ArrivalStage;
    baseIds: Iterable<string>;
};

/** The arrival as it is saved: with the rank of its stage, and its bases ascending and each once. */
export function scheduleArrival({ stage, baseIds, ...plan }: ArrivalPlan): ScheduledArrival {
    return { ...plan, rank: stageRank(stage), baseIds: [...new Set(baseIds)].toSorted() };
}

/**
 * The order arrivals are processed in, the one place it is decided: by `dueAt`, then by the rank
 * of their stage (see ARRIVAL_STAGES), then by id. Ids are unique, so no two arrivals are equal,
 * and the order depends neither on when they were added nor on which server reads them.
 *
 * Ids compare as Postgres compares uuids, byte by byte, as long as they are lowercase, as
 * `randomUUID` makes them and Postgres returns them. So the list in the database is in this order
 * too (see ArrivalRepository).
 */
export function compareScheduledArrivals(
    left: Pick<ScheduledArrival, "id" | "rank" | "dueAt">,
    right: Pick<ScheduledArrival, "id" | "rank" | "dueAt">
): number {
    return (
        compareDates(left.dueAt, right.dueAt) ||
        left.rank - right.rank ||
        (left.id < right.id ? -1 : left.id > right.id ? 1 : 0)
    );
}
