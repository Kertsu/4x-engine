import type { ArrivalRecord, MapPoint } from "@4x-engine/core";

/** Where an arrival stands for operators. */
export type ArrivalState =
    /** On the list, not failed (yet): due later, or waiting for an earlier one. */
    | "waiting"
    /** On the list, failed at least once (counted as a try or not), and tried again at `retryAt`. */
    | "failing"
    /** Ended safely after failing too often. */
    | "failed"
    /** Ended safely by an operator. */
    | "cancelled";

/** An arrival as `GET /admin/arrivals` shows it. */
export type ArrivalView = {
    id: string;
    kind: string;
    dueAt: string;
    rank: number;
    baseIds: ReadonlyArray<string>;
    point: MapPoint | null;
    detailId: string | null;
    state: ArrivalState;
    tries: number;
    lastError: string | null;
    failedAt: string | null;
    /** While it is failing: since its first failure, such as how long it has run past limits. */
    failingSince: string | null;
    retryAt: string | null;
    endedAt: string | null;
};

/** A page of arrivals, and where the next one starts: null after the last. */
export type ArrivalPageView = { arrivals: Array<ArrivalView>; next: string | null };

export function toArrivalView(record: ArrivalRecord): ArrivalView {
    const { id, kind, dueAt, rank, baseIds, point, detailId, tries, lastError } = record;
    const { failedAt, failingSince, retryAt, ended } = record;

    return {
        id,
        kind,
        dueAt: dueAt.toISOString(),
        rank,
        baseIds,
        point,
        detailId,
        state: ended ? ended.how : failedAt ? "failing" : "waiting",
        tries,
        lastError,
        failedAt: failedAt?.toISOString() ?? null,
        failingSince: failingSince?.toISOString() ?? null,
        retryAt: retryAt?.toISOString() ?? null,
        endedAt: ended?.at.toISOString() ?? null,
    };
}

/** The cursor of the page after `record`: `<dueAt ISO>/<rank>/<id>`. */
export function toArrivalCursor({ dueAt, rank, id }: ArrivalRecord): string {
    return `${dueAt.toISOString()}/${rank}/${id}`;
}
