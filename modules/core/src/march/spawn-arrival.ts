import { scheduleArrival, type ScheduledArrival } from "../arrival/arrival.js";
import { spawnMapPoint } from "../map/spawn.js";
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
