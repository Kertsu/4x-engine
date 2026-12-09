import { resolveCombat, type Army, type CombatModifier } from "../combat/combat.js";
import type { ContentPack, EncounterLevel, SpawnDef } from "../content/content-pack.js";
import type { MarchResult } from "../march/march-result.js";
import { dueArrivals } from "../shared/arrival-order.js";
import { addSeconds } from "../shared/time.js";

/** A march due at a spawn. Spawn state is a pure function of every arrival at it. */
export type SpawnArrival = {
    spawnId: string;
    marchId: string;
    arrivesAt: Date;
    army: Army;
    /** The attacker's modifiers, snapshotted when the march was sent so every replay agrees. */
    modifiers: CombatModifier[];
};

export type SpawnState = {
    /** Result of every arrival up to `now`, by march id. */
    results: Map<string, MarchResult>;
    up: boolean;
    /** When a depleted spawn comes back; null while it is up. */
    respawnsAt: Date | null;
    /**
     * The latest arrival time at which the spawn was up just before its first arrival then: a
     * replay of only the arrivals from this time on gives the same results for each of them.
     */
    restartAt: Date | null;
};

/** The encounter level a spawn holds, or undefined if the pack no longer has it. */
export function levelOf(pack: ContentPack, spawn: SpawnDef): EncounterLevel | undefined {
    return pack.encounters.find((encounter) => encounter.id === spawn.encounterId)?.levels[
        spawn.level - 1
    ];
}

/**
 * Replays the arrivals at a spawn up to `now`, in arrival order (ties broken by march id). An
 * arrival while the spawn is up fights its full army; a win depletes it until
 * `arrivesAt + respawnSeconds`. An arrival while it is gone gets `no-target`. Every arrival is
 * recorded when its march is sent, before it can happen, so every reader replays the same list and
 * reaches the same results, whichever colony is read first. Nothing ticks.
 */
export function replaySpawn(
    pack: ContentPack,
    spawnId: string,
    arrivals: SpawnArrival[],
    now: Date
): SpawnState {
    const spawn = pack.map.spawns.find((candidate) => candidate.id === spawnId);
    const level = spawn && levelOf(pack, spawn);
    const due = dueArrivals(arrivals, (arrival) => arrival.spawnId === spawnId, now);

    const results = new Map<string, MarchResult>();
    let respawnsAt: Date | null = null;
    let restartAt: Date | null = null;

    for (const [index, arrival] of due.entries()) {
        const isFirstAtThisMoment = index === 0 || due[index - 1].arrivesAt < arrival.arrivesAt;
        if (isFirstAtThisMoment && (!respawnsAt || arrival.arrivesAt >= respawnsAt)) {
            restartAt = arrival.arrivesAt;
        }

        if (!spawn || !level || (respawnsAt && arrival.arrivesAt < respawnsAt)) {
            results.set(arrival.marchId, { outcome: "no-target" });
            continue;
        }

        const fight = resolveCombat(pack, arrival.army, level.army, {
            attacker: arrival.modifiers,
        });
        results.set(arrival.marchId, { outcome: "fought", ...fight });

        if (fight.winner === "attacker") {
            respawnsAt = addSeconds(arrival.arrivesAt, spawn.respawnSeconds);
        }
    }

    const up = !!spawn && (!respawnsAt || now >= respawnsAt);

    return { results, up, respawnsAt: up ? null : respawnsAt, restartAt };
}

/**
 * Where a spawn's arrival rows can be cut: every row before the returned time can be deleted
 * without changing any later replay, if no reader still needs a deleted row's own result. Pass
 * the earliest arrival of a march without a stored result as `limit` (or less): the cut is the
 * latest time up to `limit` at which the spawn was up (see SpawnState.restartAt), so a replay
 * that starts there sees it up too. Null: nothing can be cut.
 */
export function spawnPruneBefore(
    pack: ContentPack,
    spawnId: string,
    arrivals: SpawnArrival[],
    limit: Date
): Date | null {
    return replaySpawn(pack, spawnId, arrivals, limit).restartAt;
}
