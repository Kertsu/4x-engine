import type { MapPoint } from "../arrival/arrival.js";
import { resolveCombat, type Army, type CombatModifier } from "../combat/combat.js";
import type { ContentPack, EncounterLevel, SpawnDef } from "../content/content-pack.js";
import type { MarchResult } from "../march/march-result.js";
import { addSeconds } from "../shared/time.js";
import { isThere, type MapPointState } from "./map-point.js";

/**
 * A spawn on one world's map. Every world has the same spawns (`map.json` is shared), so a spawn
 * id alone names one in each of them, and each world's has a state of its own.
 */
export type SpawnPoint = { worldId: string; spawnId: string };

export function spawnMapPoint({ worldId, spawnId }: SpawnPoint): MapPoint {
    return { worldId, pointId: `spawn:${spawnId}` };
}

/** The encounter level a spawn holds, or undefined if the pack no longer has it. */
export function levelOf(pack: ContentPack, spawn: SpawnDef): EncounterLevel | undefined {
    return pack.encounters.find((encounter) => encounter.id === spawn.encounterId)?.levels[
        spawn.level - 1
    ];
}

/** Who reaches a spawn at one moment: a march alone, or everyone in a rally. */
export type SpawnAttack = {
    /** The rally's leader; null for a march alone. */
    leaderBaseId: string | null;
    attackers: ReadonlyArray<{ baseId: string; army: Army; modifiers: Array<CombatModifier> }>;
};

/**
 * What happens when `attack` reaches the spawn at `at`, whose state is `state`. While it is there,
 * they fight the army that `pack` has for it, with the modifiers fixed when each was sent, and a
 * win empties it, once, for `respawnSeconds`. While it is gone, or not in the pack any more,
 * everyone gets `no-target`. Returns each attacker's result by base, and the state to save, or null
 * when nothing changed it.
 */
export function landAtSpawn(
    pack: ContentPack,
    spawnId: string,
    state: MapPointState | null,
    { leaderBaseId, attackers }: SpawnAttack,
    at: Date
): { results: ReadonlyMap<string, MarchResult>; state: MapPointState | null } {
    const spawn = pack.map.spawns.find((candidate) => candidate.id === spawnId);
    const defenders = spawn && levelOf(pack, spawn)?.army;
    if (!defenders || !isThere(state, at)) {
        const results = attackers.map(({ baseId }) => [baseId, { outcome: "no-target" }] as const);
        return { results: new Map(results), state: null };
    }

    const { winner, results } = fight(pack, { leaderBaseId, attackers }, defenders);
    const backAt = winner === "attacker" ? addSeconds(at, spawn.respawnSeconds) : null;
    return { results, state: { asOf: at, backAt, left: null, holder: null } };
}

function fight(
    pack: ContentPack,
    { leaderBaseId, attackers }: SpawnAttack,
    defenders: Army
): { winner: string; results: ReadonlyMap<string, MarchResult> } {
    if (leaderBaseId === null) {
        const [{ baseId, army, modifiers }] = attackers;
        const fought = resolveCombat(pack, army, defenders, { attacker: modifiers });
        return {
            winner: fought.winner,
            results: new Map([[baseId, { outcome: "fought", ...fought }]]),
        };
    }

    const { attackerLossesByOwner, ...fought } = resolveCombat(
        pack,
        {
            leaderBaseId,
            participants: Object.fromEntries(attackers.map((owner) => [owner.baseId, owner])),
        },
        defenders
    );
    return {
        winner: fought.winner,
        results: new Map(
            attackers.map(({ baseId }) => [
                baseId,
                { outcome: "fought", ...fought, attackerLosses: attackerLossesByOwner[baseId] },
            ])
        ),
    };
}
