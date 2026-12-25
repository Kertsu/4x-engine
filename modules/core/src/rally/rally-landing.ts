import { scheduleArrival, type ScheduledArrival } from "../arrival/arrival.js";
import type { Rally } from "./rally.js";

/** The kind of a rally's landing on a base on the scheduled list. */
export const RALLY_LANDING_ARRIVAL_KIND = "rally-landing";

/**
 * The place of a rally's landing on the base `targetBaseId` on the scheduled list, with the id of
 * its leader's march, as for a march alone. It lists everyone in the roster that its launch saved,
 * and the target.
 */
export function rallyLandingArrival(
    { id, arrivesAt }: Rally,
    targetBaseId: string,
    roster: ReadonlyArray<string>
): ScheduledArrival {
    return scheduleArrival({
        id,
        kind: RALLY_LANDING_ARRIVAL_KIND,
        stage: "base",
        dueAt: arrivesAt,
        baseIds: [...roster, targetBaseId],
        point: null,
        detailId: id,
    });
}
