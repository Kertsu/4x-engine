import { scheduleArrival, type ScheduledArrival } from "../arrival/arrival.js";
import { replaceMarch, unresolvedMarch, type Base } from "../base/base.js";
import type { ContentPack } from "../content/content-pack.js";
import { fileReport } from "../report/report.js";
import { rallyTargetPlace, rallyTurnaround, turnedMarch, type Rally } from "./rally.js";

/**
 * The kinds of the launch of a rally on a spawn and on a base on the scheduled list. A server from
 * before landings at spawns were on the list knows `rally-launch` for the first: it would launch
 * the rally without adding its landing.
 */
export const SPAWN_LAUNCH_ARRIVAL_KIND = "spawn-rally-launch";
export const BASE_LAUNCH_ARRIVAL_KIND = "base-rally-launch";

/**
 * The place of a rally's launch on the scheduled list. It lists everyone in the rally, and the
 * target, as the landing it leads to does: the base, or the spawn's point on its map. So nothing
 * passes that landing while nobody has saved who is in it.
 */
export function launchArrival(rally: Rally): ScheduledArrival {
    const { id, launchId, launchAt, leader, joins, target } = rally;
    const place = rallyTargetPlace(rally);
    return scheduleArrival({
        id: launchId,
        kind: "baseId" in target ? BASE_LAUNCH_ARRIVAL_KIND : SPAWN_LAUNCH_ARRIVAL_KIND,
        stage: "rallyLaunch",
        dueAt: launchAt,
        baseIds: [
            leader.baseId,
            ...joins.filter(({ recalledAt }) => !recalledAt).map(({ baseId }) => baseId),
            ...place.baseIds,
        ],
        point: place.point,
        detailId: id,
    });
}

/**
 * The base once the launch is settled, which `rally` has saved: its troops turn back if they don't
 * set out. Any other base stays as it is.
 */
export function rallyLaunched(pack: ContentPack, base: Base, rally: Rally): Base {
    const march = unresolvedMarch(base, rally.id);
    const turn = march && rallyTurnaround(pack, rally, march.id, rally.launchAt);

    return turn ? replaceMarch(base, turnedMarch(march, turn)) : base;
}

/**
 * Tells a base in the rally that all of them turned back at `at` without a fight, as the launch or
 * the landing couldn't be processed.
 */
export function reportRallyReturned(base: Base, { id, leader, target }: Rally, at: Date): Base {
    const targetBaseId = "baseId" in target ? target.baseId : null;
    const reports = fileReport(base.reports, {
        // Not the rally's own id: the leader's report of the march coming home has that.
        id: `${id}:returned`,
        type: "rally.returned",
        at,
        profileBaseIds: [leader.baseId, ...(targetBaseId ? [targetBaseId] : [])],
        payload: {
            rallyId: id,
            leaderBaseId: leader.baseId,
            targetBaseId,
            spawnId: "spawnId" in target ? target.spawnId : null,
        },
    });
    return { ...base, reports };
}
