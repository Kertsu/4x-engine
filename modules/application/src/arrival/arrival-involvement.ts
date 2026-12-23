import { endOf, mergeInvolvement, type Involvement, type Repositories } from "@4x-engine/core";

import type { ArrivalKind } from "./arrival-kinds.js";

/**
 * Where these bases are involved now: the bases themselves, and the places every kind says their
 * troops are at (see ArrivalKind.involvedAt). An arrival that lists one of the bases or is at one
 * of the places involves them. The one answer to who is involved: the worker asks it to keep the
 * order, and catch-up and the check of every load and save of a base (see ArrivalGuard) to find a
 * base's arrivals with ArrivalRepository.overdueInvolving.
 *
 * It reads the places as they are: under the locks of the bases and points it returns, they stay
 * so, as whoever changes them holds those locks.
 */
export async function involvementOf(
    kinds: Iterable<ArrivalKind>,
    baseIds: ReadonlyArray<string>,
    repositories: Repositories
): Promise<Involvement> {
    const parts: Array<Partial<Involvement>> = [{ baseIds }];
    for (const kind of kinds) {
        if (kind.involvedAt && baseIds.length > 0) {
            parts.push(await kind.involvedAt(baseIds, repositories));
        }
    }

    return mergeInvolvement(...parts);
}

/**
 * For a base about to become involved at a place other than through an arrival there, such as a
 * request that stations troops at a node: locks the place, after the base's own lock (which the
 * caller holds, as for the bases among `places`), and says whether it may. It may only while no
 * arrival there due by `at` is waiting. Otherwise that earlier arrival would come to involve the
 * base only after the base's later arrivals had run, and apply to it out of order.
 */
export async function mayJoinPlaces(
    repositories: Repositories,
    places: Involvement,
    at: Date
): Promise<boolean> {
    await repositories.arrivals.lockPoints(places.points);
    const waiting = await repositories.arrivals.overdueInvolving(places, endOf(at), 1);

    return waiting.length === 0;
}

/**
 * The same for a base about to stop being involved at a place other than through an arrival
 * there, such as troops walking home from a node they hold or from an ally's base when their
 * alliance is left: locks the place, after the base's own lock, and says whether it may. It may
 * only while no arrival there due by `at` is waiting; otherwise the troops would escape that
 * earlier arrival, which has to find them where they are. The caller loads the base through the
 * services' unit of work, so it is caught up first (see catchingUp).
 */
export function mayLeavePlaces(
    repositories: Repositories,
    places: Involvement,
    at: Date
): Promise<boolean> {
    return mayJoinPlaces(repositories, places, at);
}
