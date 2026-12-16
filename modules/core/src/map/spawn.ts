import { resolveCombat, type Army, type CombatModifier } from "../combat/combat.js";
import type { ContentPack, EncounterLevel, SpawnDef } from "../content/content-pack.js";
import type { MarchResult } from "../march/march-result.js";
import { rallyParticipantsAt, type RallyReplays } from "../rally/rally.js";
import { dueArrivals } from "../shared/arrival-order.js";
import { addSeconds } from "../shared/time.js";

/**
 * A spawn on one world's map. Every world has the same spawns (`map.json` is shared), so a spawn
 * id alone names one in each of them, and each world's has a state of its own.
 */
export type SpawnPoint = { worldId: string; spawnId: string };

type ArrivalAtSpawn = SpawnPoint & {
    marchId: string;
    arrivesAt: Date;
};

/** A solo march due at a spawn. Spawn state is a pure function of every arrival at it. */
export type SpawnArrival = ArrivalAtSpawn & {
    army: Army;
    /** The attacker's modifiers, snapshotted when the march was sent so every replay agrees. */
    modifiers: Array<CombatModifier>;
};

export type RallySpawnArrival = ArrivalAtSpawn & {
    rallyId: string;
};

export type SpawnReplayArrival = SpawnArrival | RallySpawnArrival;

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

/** Whether `arrival` is at `point`: the same spawn on the same world's map. */
export function isAtSpawn(arrival: SpawnPoint, point: SpawnPoint): boolean {
    return arrival.worldId === point.worldId && arrival.spawnId === point.spawnId;
}

/**
 * Replays the arrivals at a spawn up to `now`, in arrival order (ties broken by march id). Only
 * the arrivals on the spawn's own world's map count. An
 * arrival while the spawn is up fights its full army; a win depletes it until
 * `arrivesAt + respawnSeconds`. An arrival while it is gone gets `no-target`. Every arrival is
 * recorded when its march is sent, before it can happen, so every reader replays the same list and
 * reaches the same results, whichever base is read first. Nothing ticks.
 */
export function replaySpawn(
    pack: ContentPack,
    point: SpawnPoint,
    arrivals: Array<SpawnReplayArrival>,
    now: Date,
    rallies?: RallyReplays
): SpawnState {
    const spawn = pack.map.spawns.find((candidate) => candidate.id === point.spawnId);
    const level = spawn && levelOf(pack, spawn);
    const due = dueArrivals(arrivals, (arrival) => isAtSpawn(arrival, point), now);

    const results = new Map<string, MarchResult>();
    let respawnsAt: Date | null = null;
    let restartAt: Date | null = null;

    for (const [index, arrival] of due.entries()) {
        const isFirstAtThisMoment = index === 0 || due[index - 1].arrivesAt < arrival.arrivesAt;
        if (isFirstAtThisMoment && (!respawnsAt || arrival.arrivesAt >= respawnsAt)) {
            restartAt = arrival.arrivesAt;
        }

        const defenders = respawnsAt && arrival.arrivesAt < respawnsAt ? undefined : level?.army;
        const outcomes = resolveArrival(pack, arrival, defenders, rallies);

        for (const [marchId, result] of outcomes) {
            results.set(marchId, result);
        }
        if (
            spawn &&
            outcomes.some(
                ([, result]) => result.outcome === "fought" && result.winner === "attacker"
            )
        ) {
            respawnsAt = addSeconds(arrival.arrivesAt, spawn.respawnSeconds);
        }
    }

    const up = !!spawn && (!respawnsAt || now >= respawnsAt);

    return { results, up, respawnsAt: up ? null : respawnsAt, restartAt };
}

function resolveArrival(
    pack: ContentPack,
    arrival: SpawnReplayArrival,
    defenders: Army | undefined,
    rallies: RallyReplays | undefined
): Array<[string, MarchResult]> {
    if (!("rallyId" in arrival)) {
        return [
            [
                arrival.marchId,
                defenders
                    ? {
                          outcome: "fought",
                          ...resolveCombat(pack, arrival.army, defenders, {
                              attacker: arrival.modifiers,
                          }),
                      }
                    : { outcome: "no-target" },
            ],
        ];
    }

    const rally = rallies?.byId.get(arrival.rallyId);
    if (!rally || !rallies) {
        throw new Error(`missing rally ${arrival.rallyId} for spawn replay`);
    }
    const participants = rallyParticipantsAt(rally, rallies.memberships, arrival.arrivesAt);
    if (participants.length === 0 || !defenders) {
        return participants.map(({ marchId }) => [marchId, { outcome: "no-target" }]);
    }

    const { attackerLossesByOwner, ...fight } = resolveCombat(
        pack,
        {
            leaderBaseId: rally.leader.baseId,
            participants: Object.fromEntries(participants.map((owner) => [owner.baseId, owner])),
        },
        defenders
    );
    return participants.map(({ marchId, baseId }) => [
        marchId,
        {
            outcome: "fought",
            ...fight,
            attackerLosses: attackerLossesByOwner[baseId],
        },
    ]);
}

/**
 * Where a spawn's arrival rows can be cut, on one world's map: every row of that spawn there before
 * the returned time can be deleted
 * without changing any later replay, if no reader still needs a deleted row's own result. Pass
 * the earliest arrival of a march without a stored result as `limit` (or less): the cut is the
 * latest time up to `limit` at which the spawn was up (see SpawnState.restartAt), so a replay
 * that starts there sees it up too. Null: nothing can be cut.
 */
export function spawnPruneBefore(
    pack: ContentPack,
    point: SpawnPoint,
    arrivals: Array<SpawnReplayArrival>,
    limit: Date,
    rallies?: RallyReplays
): Date | null {
    return replaySpawn(pack, point, arrivals, limit, rallies).restartAt;
}
