import { compareDates } from "./time.js";

/** Anything that arrives somewhere at a moment, on behalf of one march. */
export type Arrival = {
    marchId: string;
    arrivesAt: Date;
};

/**
 * Orders arrivals by arrival time, ties by march id, so every reader replays the same arrivals in
 * the same order.
 */
export function compareArrivals(left: Arrival, right: Arrival): number {
    return compareDates(left.arrivesAt, right.arrivesAt) || (left.marchId < right.marchId ? -1 : 1);
}

/** The arrivals that `isAtTarget` accepts, up to `now`, each march once, in arrival order. */
export function dueArrivals<T extends Arrival>(
    arrivals: Array<T>,
    isAtTarget: (arrival: T) => boolean,
    now: Date
): Array<T> {
    const seenMarchIds = new Set<string>();

    return arrivals
        .filter((arrival) => isAtTarget(arrival) && arrival.arrivesAt <= now)
        .filter(
            (arrival) => !seenMarchIds.has(arrival.marchId) && seenMarchIds.add(arrival.marchId)
        )
        .toSorted(compareArrivals);
}
