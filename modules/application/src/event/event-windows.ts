import {
    findScheduledWindow,
    scheduleIdOf,
    windowRuns,
    type ContentPack,
    type EventWindow,
    type Repositories,
} from "@4x-engine/core";

/**
 * The windows among `ids` that exist, by id: a one-off window's, or a schedule's as
 * `<scheduleId>:<startsAt>`. One with fixed times (see core's SavedWindows) has those; a schedule's
 * window without them exists only while the pack has its template. A window that doesn't run (see
 * windowRuns) exists for nobody, also when a server with an older pack saved points in it.
 */
export async function windowsIn(
    pack: ContentPack,
    { events }: Repositories,
    ids: Array<string>
): Promise<Map<string, EventWindow>> {
    const windows = [...(await events.savedWindows(ids))];
    const saved = new Set(windows.map((window) => window.id));
    const others = ids.filter((id) => !saved.has(id));
    windows.push(...(await events.windowsByIds(others.filter((id) => scheduleIdOf(id) === null))));
    for (const id of others) {
        const scheduleId = scheduleIdOf(id);
        const schedule = scheduleId && (await events.findSchedule(scheduleId));
        const window = schedule && findScheduledWindow(pack, schedule, id);
        if (window) {
            windows.push(window);
        }
    }

    return new Map(
        windows.filter((window) => windowRuns(pack, window)).map((window) => [window.id, window])
    );
}
