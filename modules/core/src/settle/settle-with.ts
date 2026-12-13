import { alliedBy, type Allied, type Membership } from "../alliance/alliance.js";
import { attackResultFor, type AttackResult } from "../attack/incoming-attack.js";
import type { Colony } from "../colony/colony.js";
import { grantsAt } from "../colony/grants.js";
import type { ContentPack } from "../content/content-pack.js";
import { withFrozenTotals, type EventResult } from "../event/event-ranking.js";
import type { EventSchedule } from "../event/event-schedule.js";
import { maxClaimSeconds, type AlliancePoints } from "../event/event.js";
import type { NodeArrival } from "../gather/node.js";
import type { SpawnReplayArrival } from "../map/spawn.js";
import type { MarchResult } from "../march/march-result.js";
import type { March } from "../march/march.js";
import {
    getRallyReplay,
    rallyParticipantsAt,
    type Rally,
    type RallyReplays,
} from "../rally/rally.js";
import type { Reinforcement, ReinforcementDefence } from "../reinforcement/reinforcement.js";
import { scoutResultAtArrival, type ScoutResult } from "../scout/scout-landing.js";
import type { ScoutRepository } from "../scout/scout-repository.js";
import type { Scout } from "../scout/scout.js";
import { addMilliseconds, addSeconds } from "../shared/time.js";
import type { Transfer } from "../transfer/transfer.js";
import { settle } from "./settle.js";

/** Where settleWith reads other colonies' state. The application backs it with repositories. */
export type SettleSources = {
    colony(id: string): Promise<Colony | null>;
    /** Arrivals at the given spawns at or before `upTo`. */
    spawnArrivals(upTo: Date, spawnIds: Array<string>): Promise<Array<SpawnReplayArrival>>;
    /** The rallies and their join rows for arrivals or still-outbound deployments. */
    rallies(ids: Array<string>): Promise<Array<Rally>>;
    /** Arrivals at the given nodes at or before `upTo`. */
    nodeArrivals(upTo: Date, nodeIds: Array<string>): Promise<Array<NodeArrival>>;
    /** A landed attack's result, once its defender has saved it; null before that. */
    attackResult(attackId: string): Promise<AttackResult | null>;
    /** Shipments involving the colony with arrival in (`after`, `upTo`], without reading its counterpart. */
    transferArrivals(colonyId: string, after: Date, upTo: Date): Promise<Array<Transfer>>;
    scouts: Pick<ScoutRepository, "arrivals" | "result">;
    /** Every alliance stint, past or current, of the given colonies. */
    memberships(colonyIds: Array<string>): Promise<Array<Membership>>;
    /** Every recurring event schedule, so facts can score in their windows. */
    eventSchedules(): Promise<Array<EventSchedule>>;
    /** Other colonies' event points for `allianceIds` in windows ending after `endedAfter`. */
    alliancePoints(
        allianceIds: Array<string>,
        endedAfter: Date,
        exceptColonyId: string
    ): Promise<Array<AlliancePoints>>;
    /** The results of those of `windowIds` that are finalised. */
    eventResults(windowIds: Array<string>): Promise<Array<EventResult>>;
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
 *
 * The fights the colony's own deployments took part in are read the same way: from what their host
 * has saved, or by replaying the host, without saving, to the moment needed (see
 * resolveDefences). A host's replay needs nothing from its allies: their deployments carry
 * everything they fight with, fixed when sent or recalled.
 *
 * The colony also gains the windows of every event schedule that facts up to `now` can score in,
 * and other colonies' points for its alliances since its last settle, whose claim periods may end
 * by `now`.
 */
export function settleWith(
    pack: ContentPack,
    sources: SettleSources,
    colony: Colony,
    now: Date,
    scope: AttackScope = "all"
): Promise<Colony> {
    return replay(pack, sources, colony, now, scope, { resolved: new Map() });
}

type ScoutReplay = { resolved: Map<string, ScoutResult>; before?: Date };

async function replay(
    pack: ContentPack,
    sources: SettleSources,
    colony: Colony,
    now: Date,
    scope: AttackScope,
    scoutReplay: ScoutReplay
): Promise<Colony> {
    const spawnIds = unresolvedTargets(colony, (march) => march.spawnId);
    const spawnArrivals = spawnIds.length > 0 ? await sources.spawnArrivals(now, spawnIds) : [];
    const rallyIds = [
        ...unresolvedTargets(colony, (march) => march.rally?.id ?? null),
        ...colony.incoming.flatMap((attack) =>
            !attack.result && "rallyId" in attack ? [attack.rallyId] : []
        ),
    ];
    const rallies = await rallyReplaysFor(sources, spawnArrivals, rallyIds);

    const attackResults = new Map<string, MarchResult>();
    for (const march of colony.marches) {
        const dueAt = scope === "all" ? march.arrivesAt : march.returnsAt;

        if (march.targetColonyId !== null && !march.result && dueAt <= now) {
            if (
                march.rally &&
                !rallyParticipantsAt(
                    getRallyReplay(rallies, march.rally.id),
                    rallies.memberships,
                    march.arrivesAt
                ).some((owner) => owner.marchId === march.id)
            ) {
                continue;
            }
            const result = await resolveAttack(pack, sources, march);
            attackResults.set(march.id, attackResultFor(result, colony.id));
        }
    }

    const reinforcementDefences = new Map<string, Array<ReinforcementDefence>>();
    for (const row of colony.reinforcements) {
        if (row.senderColonyId === colony.id && !row.returned) {
            const defences = await resolveDefences(pack, sources, row, now, scope);
            if (defences) {
                reinforcementDefences.set(row.id, defences);
            }
        }
    }

    const nodeArrivals = await nodeArrivalsFor(sources, colony, now);

    // Allies at the nodes, and attackers that may have become allies before landing.
    const attackerIds = colony.incoming
        .filter((attack) => !attack.result)
        .map((attack) => attack.attackerColonyId);
    const allied = await alliesOf(sources, [
        colony.id,
        ...attackerIds,
        ...nodeArrivals.map((arrival) => arrival.colonyId),
    ]);

    const schedules = await sources.eventSchedules();
    const alliancePoints = await alliancePointsFor(pack, sources, colony);
    const transfers =
        colony.resourcesAt < now
            ? await sources.transferArrivals(colony.id, colony.resourcesAt, now)
            : [];

    const scoutRows =
        colony.resourcesAt < now
            ? await sources.scouts.arrivals(colony.id, colony.resourcesAt, now)
            : [];
    const scoutLandings = [];
    const scoutResults = new Map<string, ScoutResult>();
    for (const { scout, result } of scoutRows) {
        if (scoutReplay.before && scout.arrivesAt >= scoutReplay.before) {
            continue;
        }
        const resolved =
            result ?? (await resolveScout(pack, sources, colony, scout, scoutReplay.resolved));
        if (!result) {
            scoutResults.set(scout.id, resolved);
        }
        scoutLandings.push({ scout, result: resolved });
    }

    const settled = settle(pack, colony, now, {
        spawnArrivals,
        rallies,
        attackResults,
        reinforcementDefences,
        transfers,
        scoutLandings,
        nodeArrivals,
        allied,
        schedules,
        alliancePoints,
    });
    return scoutResults.size > 0 ? { ...settled, scoutResults } : settled;
}

/** Earlier scouts can affect event rewards; same-time scout reports cannot affect this intel. */
async function resolveScout(
    pack: ContentPack,
    sources: SettleSources,
    colony: Colony,
    scout: Scout,
    resolved: Map<string, ScoutResult>
): Promise<ScoutResult> {
    const cached = resolved.get(scout.id);
    if (cached) {
        return cached;
    }

    const { senderColonyId, targetColonyId, arrivesAt } = scout;
    const isSender = colony.id === senderColonyId;
    const other = await sources.colony(isSender ? targetColonyId : senderColonyId);
    const saved = await sources.scouts.result(scout.id);
    if (saved) {
        return saved;
    }
    if (!other || other.resourcesAt >= arrivesAt) {
        throw new Error(`Scout ${scout.id} has no replayable colony or saved result`);
    }

    const arrival = { resolved, before: arrivesAt };
    const local = await replay(pack, sources, colony, arrivesAt, "returns", arrival);
    const remote = await replay(pack, sources, other, arrivesAt, "returns", arrival);
    const [sender, target] = isSender ? [local, remote] : [remote, local];
    const result = scoutResultAtArrival(pack, target, scout, {
        allied: alliedBy([...sender.memberships, ...target.memberships]),
        senderScoutDetail: grantsAt(pack, sender, arrivesAt).scoutDetail,
    });
    resolved.set(scout.id, result);
    return result;
}

/** Loads the history for rallies in the spawn timeline and any other rallies being settled. */
export async function rallyReplaysFor(
    sources: Pick<SettleSources, "rallies" | "memberships">,
    arrivals: Array<SpawnReplayArrival>,
    pendingRallyIds: Array<string> = []
): Promise<RallyReplays> {
    const ids = new Set(pendingRallyIds);
    for (const arrival of arrivals) {
        if ("rallyId" in arrival) {
            ids.add(arrival.rallyId);
        }
    }
    const rallies = ids.size > 0 ? await sources.rallies([...ids]) : [];
    return {
        byId: new Map(rallies.map((rally) => [rally.id, rally])),
        memberships: await rallyMemberships(sources, rallies),
    };
}

/** History for every colony in these rally rosters. */
export function rallyMemberships(
    sources: Pick<SettleSources, "memberships">,
    rallies: Array<Rally>
): Promise<Array<Membership>> {
    const colonies = new Set(
        rallies.flatMap(({ leader, joins }) => [
            leader.colonyId,
            ...joins.map(({ colonyId }) => colonyId),
        ])
    );
    return colonies.size > 0 ? sources.memberships([...colonies]) : Promise.resolve([]);
}

/**
 * Other colonies' points for every alliance the colony was in since its last settle, in windows
 * whose claim period can end after it: those it may deliver alliance tiers for. A finalised
 * window's are its frozen totals.
 */
function alliancePointsFor(
    pack: ContentPack,
    sources: Pick<SettleSources, "alliancePoints" | "eventResults">,
    colony: Colony
): Promise<Array<AlliancePoints>> {
    const allianceIds = colony.memberships
        .filter((stint) => stint.leftAt === null || stint.leftAt > colony.resourcesAt)
        .map((stint) => stint.allianceId);
    if (allianceIds.length === 0) {
        return Promise.resolve([]);
    }

    const endedAfter = addSeconds(colony.resourcesAt, -maxClaimSeconds(pack));

    return frozenAlliancePoints(sources, [...new Set(allianceIds)], endedAfter, colony.id);
}

/**
 * Other colonies' points for `allianceIds` in windows ending after `endedAfter` (see
 * SettleSources.alliancePoints), with the frozen totals of finalised windows (see
 * withFrozenTotals).
 */
export async function frozenAlliancePoints(
    sources: Pick<SettleSources, "alliancePoints" | "eventResults">,
    allianceIds: Array<string>,
    endedAfter: Date,
    exceptColonyId: string
): Promise<Array<AlliancePoints>> {
    const others = await sources.alliancePoints(allianceIds, endedAfter, exceptColonyId);
    if (others.length === 0) {
        return others;
    }

    const windowIds = [...new Set(others.map((entry) => entry.window.id))];

    return withFrozenTotals(others, await sources.eventResults(windowIds));
}

/** Who is allied at each of `arrivals`: the history of every colony that sent one. */
export function alliesAt(
    sources: Pick<SettleSources, "memberships">,
    arrivals: Array<NodeArrival>
): Promise<Allied> {
    return alliesOf(
        sources,
        arrivals.map((arrival) => arrival.colonyId)
    );
}

/** Every arrival up to `now` at the nodes where the colony has marches without a result. */
export function nodeArrivalsFor(
    sources: Pick<SettleSources, "nodeArrivals">,
    colony: Colony,
    now: Date
): Promise<Array<NodeArrival>> {
    const nodeIds = unresolvedTargets(colony, (march) => march.nodeId);

    return nodeIds.length > 0 ? sources.nodeArrivals(now, nodeIds) : Promise.resolve([]);
}

/** Who is allied among `colonyIds`, at any moment: their membership history. */
async function alliesOf(
    sources: Pick<SettleSources, "memberships">,
    colonyIds: Array<string>
): Promise<Allied> {
    const uniqueIds = [...new Set(colonyIds)];

    return alliedBy(uniqueIds.length > 1 ? await sources.memberships(uniqueIds) : []);
}

/** The distinct targets (spawn or node ids) of the colony's marches without a result. */
function unresolvedTargets(
    colony: Colony,
    targetOf: (march: March) => string | null
): Array<string> {
    const targetIds = colony.marches.flatMap((march) => {
        const targetId = targetOf(march);
        return !march.result && targetId !== null ? [targetId] : [];
    });

    return [...new Set(targetIds)];
}

async function resolveAttack(
    pack: ContentPack,
    sources: SettleSources,
    march: March
): Promise<AttackResult> {
    const attackId = march.rally?.id ?? march.id;
    const stored = await sources.attackResult(attackId);
    if (stored) {
        return stored;
    }

    const defender = await sources.colony(march.targetColonyId!);
    const landed = defender
        ? (await settleWith(pack, sources, defender, march.arrivesAt, "returns")).incoming.find(
              (attack) => attack.marchId === attackId
          )?.result
        : undefined;

    // If the defender saved a settle past the landing while we read it, its row no longer lists
    // the attack, but the result it stored is now there.
    return landed ?? (await sources.attackResult(attackId)) ?? { outcome: "no-target" };
}

/**
 * The defences of one of the colony's deployments that its state at `now` depends on, or null if
 * none can have happened yet. With scope `all`, every one by `now`. With `returns`, only those
 * that can change when it comes home by `now`: a fight that wipes it out sends it home one full
 * leg later, so only fights before `now` less a leg matter.
 *
 * The host is replayed to a moment strictly before `now` in `returns` scope, since a leg takes
 * time, and its replay only reads its own marches and other hosts the same way, so every nested
 * replay goes back in time and ends, even when two colonies reinforce each other. Only the root
 * read, in `all` scope, replays a host up to `now` itself.
 */
async function resolveDefences(
    pack: ContentPack,
    sources: SettleSources,
    row: Reinforcement,
    now: Date,
    scope: AttackScope
): Promise<Array<ReinforcementDefence> | null> {
    const legMs = row.arrivesAt.getTime() - row.startedAt.getTime();
    const needed = scope === "all" ? now : addMilliseconds(now, -legMs);
    const upTo = row.recall && row.recall.at < needed ? row.recall.at : needed;
    if (upTo < row.arrivesAt) {
        return null;
    }

    const host = await sources.colony(row.hostColonyId);
    if (!host) {
        return null;
    }
    const known =
        host.resourcesAt >= upTo ? host : await settleWith(pack, sources, host, upTo, "returns");
    const hosted = known.reinforcements.find((candidate) => candidate.id === row.id) ?? row;

    return hosted.defences.filter((defence) => defence.at <= upTo);
}
