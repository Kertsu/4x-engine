import { scheduleArrival, type ScheduledArrival } from "../arrival/arrival.js";
import { replaceMarch, unresolvedMarch, type Base } from "../base/base.js";
import type { ContentPack } from "../content/content-pack.js";
import { fileReport } from "../report/report.js";
import { rallyTurnaround, turnedMarch, type Rally } from "./rally.js";

/** The kind of the launch of a rally on a spawn on the scheduled list. */
export const LAUNCH_ARRIVAL_KIND = "rally-launch";

/**
 * The kind of the launch of a rally on a base. A server from before the landing was on the list
 * knows only the other one: it would launch this rally without adding its landing.
 */
export const BASE_LAUNCH_ARRIVAL_KIND = "base-rally-launch";

/**
 * The place of a rally's launch on the scheduled list. It lists everyone in the rally, and the
 * target, as the landing it leads to does: the base, or the spawn's point on its map. So nothing
 * passes that landing while nobody has saved who is in it.
 */
export function launchArrival({
    id,
    launchId,
    worldId,
    launchAt,
    leader,
    joins,
    target,
}: Rally): ScheduledArrival {
    return scheduleArrival({
        id: launchId,
        kind: "baseId" in target ? BASE_LAUNCH_ARRIVAL_KIND : LAUNCH_ARRIVAL_KIND,
        stage: "rallyLaunch",
        dueAt: launchAt,
        baseIds: [
            leader.baseId,
            ...joins.filter(({ recalledAt }) => !recalledAt).map(({ baseId }) => baseId),
            ...("baseId" in target ? [target.baseId] : []),
        ],
        point: "spawnId" in target ? { worldId, pointId: `spawn:${target.spawnId}` } : null,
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
