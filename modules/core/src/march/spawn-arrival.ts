import { scheduleArrival, type ScheduledArrival } from "../arrival/arrival.js";
import type { Base } from "../base/base.js";
import { spawnMapPoint } from "../map/spawn.js";
import { fileReport } from "../report/report.js";
import type { March } from "./march.js";

/** The kind of a march reaching a spawn on the scheduled list. */
export const SPAWN_MARCH_ARRIVAL_KIND = "spawn-march";

/** The place of the base's march to a spawn on the scheduled list, with the march's id. */
export function spawnMarchArrival(baseId: string, march: March): ScheduledArrival {
    return scheduleArrival({
        id: march.id,
        kind: SPAWN_MARCH_ARRIVAL_KIND,
        stage: "mapPoint",
        dueAt: march.arrivesAt,
        baseIds: [baseId],
        point: spawnMapPoint({ worldId: march.worldId, spawnId: march.spawnId! }),
        detailId: march.id,
    });
}

/** Tells the base that its march turned back at the spawn instead of fighting, at `at`. */
export function reportMarchReturned(base: Base, { id, spawnId }: March, at: Date): Base {
    const reports = fileReport(base.reports, {
        // Not the march's own id: the report of it coming home has that.
        id: `${id}:returned`,
        type: "march.returned",
        at,
        payload: { marchId: id, spawnId },
    });
    return { ...base, reports };
}
