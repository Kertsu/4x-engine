import type { RallyReplays, Repositories, SpawnReplayArrival } from "@4x-engine/core";

/**
 * The arrivals at spawns that are known, with the rallies among them: without those of rallies
 * whose launch isn't processed. For a view of the map, which waits for no arrival and may show a
 * rally as on its way a moment longer, and for pruning, which keeps such a row anyway.
 */
export async function launchedArrivals(
    { rallies }: Pick<Repositories, "rallies">,
    arrivals: Array<SpawnReplayArrival>
): Promise<{ arrivals: Array<SpawnReplayArrival>; rallies: RallyReplays }> {
    const decided = await rallies.findDecided(
        arrivals.flatMap((arrival) => ("rallyId" in arrival ? [arrival.rallyId] : []))
    );
    const byId = new Map(decided.map((rally) => [rally.id, rally]));

    return {
        arrivals: arrivals.filter(
            (arrival) => !("rallyId" in arrival) || byId.has(arrival.rallyId)
        ),
        rallies: byId,
    };
}
