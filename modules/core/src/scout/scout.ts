import { scheduleArrival, type ScheduledArrival } from "../arrival/arrival.js";

export type Scout = {
    id: string;
    senderBaseId: string;
    targetBaseId: string;
    startedAt: Date;
    arrivesAt: Date;
    returnsAt: Date;
    recalledAt: Date | null;
};

/** The kind of a scout's landing on the scheduled list. */
export const SCOUT_ARRIVAL_KIND = "scout";

/** The place of the scout's landing on the scheduled list, with the scout's own id. */
export function scoutArrival({
    id,
    senderBaseId,
    targetBaseId,
    arrivesAt,
}: Scout): ScheduledArrival {
    return scheduleArrival({
        id,
        kind: SCOUT_ARRIVAL_KIND,
        stage: "scout",
        dueAt: arrivesAt,
        baseIds: [senderBaseId, targetBaseId],
        point: null,
        detailId: id,
    });
}

/** From the moment it is saved, also when a clock ahead sent it and it starts after `now`. */
export function isScoutOut(scout: Scout, now: Date): boolean {
    return now < scout.returnsAt;
}
