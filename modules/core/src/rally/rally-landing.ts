import { scheduleArrival, type ScheduledArrival } from "../arrival/arrival.js";
import { rallyTargetPlace, type Rally } from "./rally.js";

/** The kinds of a rally's landing on a base and at a spawn on the scheduled list. */
export const RALLY_LANDING_ARRIVAL_KIND = "rally-landing";
export const SPAWN_RALLY_LANDING_ARRIVAL_KIND = "spawn-rally-landing";

/**
 * The place of a rally's landing on the scheduled list, with the id of its leader's march, as for a
 * march alone. It lists everyone in the roster that its launch saved, and the target: the base, or
 * the spawn's point on its map.
 */
export function rallyLandingArrival(rally: Rally, roster: ReadonlyArray<string>): ScheduledArrival {
    const { id, arrivesAt, target } = rally;
    const onBase = "baseId" in target;
    const place = rallyTargetPlace(rally);
    return scheduleArrival({
        id,
        kind: onBase ? RALLY_LANDING_ARRIVAL_KIND : SPAWN_RALLY_LANDING_ARRIVAL_KIND,
        stage: onBase ? "base" : "mapPoint",
        dueAt: arrivesAt,
        baseIds: [...roster, ...place.baseIds],
        point: place.point,
        detailId: id,
    });
}
