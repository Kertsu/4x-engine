import { alliedBy, type Allied, type Membership } from "./alliance.js";
import { settle, type Colony, type March } from "./colony.js";
import type { ContentPack } from "./content.js";
import type { NodeArrival } from "./gather.js";
import type { MarchResult, SpawnArrival } from "./map.js";

/** Where settleWith reads other colonies' state. The application backs it with repositories. */
export type SettleSources = {
    colony(id: string): Promise<Colony | null>;
    /** Arrivals at the given spawns at or before `upTo`. */
    spawnArrivals(upTo: Date, spawnIds: string[]): Promise<SpawnArrival[]>;
    /** Arrivals at the given nodes at or before `upTo`. */
    nodeArrivals(upTo: Date, nodeIds: string[]): Promise<NodeArrival[]>;
    /** A landed attack's result, once its defender has saved it; null before that. */
    attackResult(marchId: string): Promise<MarchResult | null>;
    /** Every alliance stint, past or current, of the given colonies. */
    memberships(colonyIds: string[]): Promise<Membership[]>;
};

/**
 * Which of the colony's attacks to resolve: `all` that have arrived (to show their results), or
 * only those whose `returns` are due, which is all the colony's own state depends on.
 */
export type AttackScope = "all" | "returns";

/**
 * Settles a colony to `now` with everything its marches need from other colonies: arrivals at
 * the spawns and nodes they target, and the result of each attack on another colony.
 *
 * An attack's result is the defender's state when it lands, so it is resolved by settling the
 * defender to the attack's arrivesAt. A colony's state there depends only on its own marches'
 * returns before then, and each return comes strictly after its march arrived, so every step of
 * that recursion goes back in time and it ends, even when two colonies attack each other. Nothing
 * is written: every reader works out the same result, whichever colony it reads first. Once the
 * defender has saved a settle past the landing, its stored result is used instead (the defender
 * can no longer be replayed from before that point).
 */
export async function settleWith(
    pack: ContentPack,
    src: SettleSources,
    c: Colony,
    now: Date,
    scope: AttackScope = "all"
): Promise<Colony> {
    const attacks = new Map<string, MarchResult>();
    for (const m of c.marches) {
        const due = scope === "all" ? m.arrivesAt : m.returnsAt;
        if (m.targetColonyId !== null && !m.result && due <= now) {
            attacks.set(m.id, await attackResult(pack, src, m));
        }
    }
    const spawnIds = [
        ...new Set(c.marches.flatMap((m) => (!m.result && m.spawnId !== null ? [m.spawnId] : []))),
    ];
    const arrivals = spawnIds.length > 0 ? await src.spawnArrivals(now, spawnIds) : [];
    const nodeRows = await nodeArrivalsFor(src, c, now);
    // Allies at the nodes, and attackers that may have become allies before landing.
    const others = c.incoming.filter((a) => !a.result).map((a) => a.attackerColonyId);
    const allied = await alliesOf(src, [c.id, ...others, ...nodeRows.map((r) => r.colonyId)]);
    return settle(pack, c, now, arrivals, attacks, nodeRows, allied);
}

/** Who is allied among `colonyIds`, at any moment: their membership history. */
async function alliesOf(
    src: Pick<SettleSources, "memberships">,
    colonyIds: string[]
): Promise<Allied> {
    const ids = [...new Set(colonyIds)];
    return alliedBy(ids.length > 1 ? await src.memberships(ids) : []);
}

/** Who is allied at each of `rows`' arrivals: the history of every colony that sent one. */
export const alliesAt = (src: Pick<SettleSources, "memberships">, rows: NodeArrival[]) =>
    alliesOf(
        src,
        rows.map((r) => r.colonyId)
    );

/** Every arrival up to `now` at the nodes where the colony has marches without a result. */
export function nodeArrivalsFor(
    src: Pick<SettleSources, "nodeArrivals">,
    c: Colony,
    now: Date
): Promise<NodeArrival[]> {
    const nodeIds = [
        ...new Set(c.marches.flatMap((m) => (!m.result && m.nodeId !== null ? [m.nodeId] : []))),
    ];
    return nodeIds.length > 0 ? src.nodeArrivals(now, nodeIds) : Promise.resolve([]);
}

async function attackResult(pack: ContentPack, src: SettleSources, m: March) {
    const stored = await src.attackResult(m.id);
    if (stored) {
        return stored;
    }
    const target = await src.colony(m.targetColonyId!);
    const landed = target
        ? (await settleWith(pack, src, target, m.arrivesAt, "returns")).incoming.find(
              (a) => a.marchId === m.id
          )?.result
        : undefined;
    // If the defender saved a settle past the landing while we read it, its row no longer lists
    // the attack, but the result it stored is now there.
    return landed ?? (await src.attackResult(m.id)) ?? { outcome: "no-target" as const };
}
