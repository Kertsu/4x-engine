import {
    landAtSpawn,
    marchLanded,
    settle,
    spawnMapPoint,
    type Base,
    type ContentPack,
    type MapPointState,
    type SettleInputs,
} from "../src/index.js";

/** What the map keeps of each spawn something happened to, by its point. */
export type Spawns = Map<string, MapPointState>;

/**
 * Settles the base to `now`, with its own marches to spawns landing on the way, first to last, as
 * the list of arrivals does. Those of several bases share `spawns`, and land in the order of the
 * calls. Rallies are left out.
 */
export function settleWithHunts(
    pack: ContentPack,
    base: Base,
    now: Date,
    { spawns = new Map(), ...inputs }: SettleInputs & { spawns?: Spawns } = {}
): Base {
    const [next] = base.marches
        .filter(
            ({ spawnId, rally, result, arrivesAt }) =>
                spawnId && !rally && !result && arrivesAt <= now
        )
        .toSorted((left, right) => left.arrivesAt.getTime() - right.arrivesAt.getTime());
    if (!next) {
        return settle(pack, base, now, inputs);
    }

    const { id, worldId, army, modifiers, arrivesAt } = next;
    const spawnId = next.spawnId!;
    const point = JSON.stringify(spawnMapPoint({ worldId, spawnId }));
    const attack = { leaderBaseId: null, attackers: [{ baseId: base.id, army, modifiers }] };
    const landed = landAtSpawn(pack, spawnId, spawns.get(point) ?? null, attack, arrivesAt);
    if (landed.state) {
        spawns.set(point, landed.state);
    }

    const settled = settle(pack, base, arrivesAt, inputs);
    const march = settled.marches.find((candidate) => candidate.id === id)!;
    const result = landed.results.get(base.id)!;
    return settleWithHunts(pack, marchLanded(pack, settled, march, result, [base.id]), now, {
        spawns,
        ...inputs,
    });
}
