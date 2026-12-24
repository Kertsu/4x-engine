import { alliedBy, type Allied, type Membership } from "../alliance/alliance.js";
import { attackResultFor, type AttackResult } from "../attack/incoming-attack.js";
import type { Base } from "../base/base.js";
import { grantsAt } from "../base/grants.js";
import type { ContentPack } from "../content/content-pack.js";
import type { AlliancePointsQuery } from "../event/event-repository.js";
import {
    missingScheduledWindows,
    type EventSchedule,
    type SavedWindows,
} from "../event/event-schedule.js";
import {
    claimEndsAt,
    maxClaimSeconds,
    templateOf,
    type AlliancePoints,
    type EventWindow,
} from "../event/event.js";
import type { NodeArrival, NodePoint } from "../gather/node.js";
import type { SpawnPoint, SpawnReplayArrival } from "../map/spawn.js";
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
import { landTransfer } from "../transfer/transfer-landing.js";
import type { Transfer } from "../transfer/transfer.js";
import { settle } from "./settle.js";

/** Where settleWith reads other bases' state. The application backs it with repositories. */
export type SettleSources = {
    base(id: string): Promise<Base | null>;
    /** Arrivals at the given spawns, each on its world's map, at or before `upTo`. */
    spawnArrivals(upTo: Date, points: Array<SpawnPoint>): Promise<Array<SpawnReplayArrival>>;
    /** The rallies and their join rows for arrivals or still-outbound deployments. */
    rallies(ids: Array<string>): Promise<Array<Rally>>;
    /** Arrivals at the given nodes, each on its world's map, at or before `upTo`. */
    nodeArrivals(upTo: Date, points: Array<NodePoint>): Promise<Array<NodeArrival>>;
    /** A landed attack's result, once its defender has saved it; null before that. */
    attackResult(attackId: string): Promise<AttackResult | null>;
    /**
     * Shipments to the base that arrive at exactly `at` and are still on the list of arrivals: a
     * scout landing then sees them, as they come first (see resolveScout).
     */
    transfersLandingAt(baseId: string, at: Date): Promise<Array<Transfer>>;
    scouts: Pick<ScoutRepository, "arrivals" | "result">;
    /** Every alliance stint, past or current, of the given bases. */
    memberships(baseIds: Array<string>): Promise<Array<Membership>>;
    /** Every recurring event schedule, so facts can score in their windows. */
    eventSchedules(): Promise<Array<EventSchedule>>;
    /** The windows among `ids` whose times are fixed; see SavedWindows. */
    savedWindows(ids: Array<string>): Promise<Array<EventWindow>>;
    /** Alliances' event points, per window; see EventRepository.alliancePoints. */
    alliancePoints(query: AlliancePointsQuery): Promise<Array<AlliancePoints>>;
};

/**
 * Which of the base's attacks to resolve: `all` that have arrived (to show their results), or
 * only those whose `returns` are due, which is all the base's own state depends on.
 */
export type AttackScope = "all" | "returns";

/**
 * Settles a base to `now` with everything its marches need from other bases: arrivals at
 * the spawns and nodes they target, and the result of each attack on another base.
 *
 * An attack's result is the defender's state when it lands, so it is resolved by settling the
 * defender to the attack's arrivesAt. A base's state there depends only on its own marches'
 * returns before then, and each return comes strictly after its march arrived, so every step of
 * that recursion goes back in time and it ends, even when two bases attack each other. Nothing
 * is written: every reader works out the same result, whichever base it reads first. Once the
 * defender has saved a settle past the landing, its stored result is used instead (the defender
 * can no longer be replayed from before that point).
 *
 * The fights the base's own deployments took part in are read the same way: from what their host
 * has saved, or by replaying the host, without saving, to the moment needed (see
 * resolveDefences). A host's replay needs nothing from its allies: their deployments carry
 * everything they fight with, fixed when sent or recalled.
 *
 * The base also gains the windows of every event schedule that facts up to `now` can score in,
 * and other bases' points for its alliances since its last settle, whose claim periods may end
 * by `now`.
 */
export function settleWith(
    pack: ContentPack,
    sources: SettleSources,
    base: Base,
    now: Date,
    scope: AttackScope = "all"
): Promise<Base> {
    return replay(pack, sources, base, now, scope, { resolved: new Map() });
}

type ScoutReplay = { resolved: Map<string, ScoutResult>; before?: Date };

async function replay(
    pack: ContentPack,
    sources: SettleSources,
    base: Base,
    now: Date,
    scope: AttackScope,
    scoutReplay: ScoutReplay
): Promise<Base> {
    const spawns = unresolvedTargets(base, (march) =>
        march.spawnId === null ? null : { worldId: march.worldId, spawnId: march.spawnId }
    );
    const spawnArrivals = spawns.length > 0 ? await sources.spawnArrivals(now, spawns) : [];
    const rallyIds = [
        ...unresolvedTargets(base, (march) => march.rally?.id ?? null),
        ...base.incoming.flatMap((attack) =>
            !attack.result && "rallyId" in attack ? [attack.rallyId] : []
        ),
    ];
    const rallies = await rallyReplaysFor(sources, spawnArrivals, rallyIds);

    const attackResults = new Map<string, MarchResult>();
    for (const march of base.marches) {
        const dueAt = scope === "all" ? march.arrivesAt : march.returnsAt;

        if (march.targetBaseId !== null && !march.result && dueAt <= now) {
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
            attackResults.set(march.id, attackResultFor(result, base.id));
        }
    }

    const reinforcementDefences = new Map<string, Array<ReinforcementDefence>>();
    for (const row of base.reinforcements) {
        if (row.senderBaseId === base.id && !row.returned) {
            const defences = await resolveDefences(pack, sources, row, now, scope);
            if (defences) {
                reinforcementDefences.set(row.id, defences);
            }
        }
    }

    const nodeArrivals = await nodeArrivalsFor(sources, base, now);

    // Allies at the nodes, and attackers that may have become allies before landing.
    const attackerIds = base.incoming
        .filter((attack) => !attack.result)
        .map((attack) => attack.attackerBaseId);
    const allied = await alliesOf(sources, [
        base.id,
        ...attackerIds,
        ...nodeArrivals.map((arrival) => arrival.baseId),
    ]);

    const schedules = await sources.eventSchedules();
    // In this order: a window finalised between the two reads then still counts its frozen totals.
    const savedWindows = await savedWindowsFor(pack, sources, base, schedules, now);
    const alliancePoints = await alliancePointsFor(pack, sources, base, savedWindows);
    const scoutRows =
        base.resourcesAt < now ? await sources.scouts.arrivals(base.id, base.resourcesAt, now) : [];
    const scoutLandings = [];
    const scoutResults = new Map<string, ScoutResult>();
    for (const { scout, result } of scoutRows) {
        if (scoutReplay.before && scout.arrivesAt >= scoutReplay.before) {
            continue;
        }
        const resolved =
            result ?? (await resolveScout(pack, sources, base, scout, scoutReplay.resolved));
        if (!result) {
            scoutResults.set(scout.id, resolved);
        }
        scoutLandings.push({ scout, result: resolved });
    }

    const settled = settle(pack, base, now, {
        spawnArrivals,
        rallies,
        attackResults,
        reinforcementDefences,
        scoutLandings,
        nodeArrivals,
        allied,
        schedules,
        savedWindows,
        alliancePoints,
    });
    return scoutResults.size > 0 ? { ...settled, scoutResults } : settled;
}

/**
 * Earlier scouts can affect event rewards; same-time scout reports cannot affect this intel.
 *
 * Shipments that reach the target at the same instant land before the scout. Earlier ones are in
 * its saved state, but one of the same instant may still be on the list of arrivals: this settle
 * may be the one it is about to land in. Until scouts are on that list too, they are added here.
 *
 * A scout may have arrived before the other base's last save without a result: a server with a late
 * clock sent it before sends counted from what is saved. It finds that base as it was saved, so
 * that it doesn't hold up everyone who settles this one.
 */
async function resolveScout(
    pack: ContentPack,
    sources: SettleSources,
    base: Base,
    scout: Scout,
    resolved: Map<string, ScoutResult>
): Promise<ScoutResult> {
    const cached = resolved.get(scout.id);
    if (cached) {
        return cached;
    }

    const { senderBaseId, targetBaseId, arrivesAt } = scout;
    const isSender = base.id === senderBaseId;
    const other = await sources.base(isSender ? targetBaseId : senderBaseId);
    const saved = await sources.scouts.result(scout.id);
    if (saved) {
        return saved;
    }
    if (!other) {
        throw new Error(`Scout ${scout.id} has no other base or saved result`);
    }

    const arrival = { resolved, before: arrivesAt };
    const local = await replay(pack, sources, base, arrivesAt, "returns", arrival);
    const remote = await replay(pack, sources, other, arrivesAt, "returns", arrival);
    const [sender, replayed] = isSender ? [local, remote] : [remote, local];
    const landing = await sources.transfersLandingAt(targetBaseId, arrivesAt);
    const target = landing.reduce(
        (current, transfer) => landTransfer(pack, current, transfer),
        replayed
    );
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

/** History for every base in these rally rosters. */
export function rallyMemberships(
    sources: Pick<SettleSources, "memberships">,
    rallies: Array<Rally>
): Promise<Array<Membership>> {
    const bases = new Set(
        rallies.flatMap(({ leader, joins }) => [
            leader.baseId,
            ...joins.map(({ baseId }) => baseId),
        ])
    );
    return bases.size > 0 ? sources.memberships([...bases]) : Promise.resolve([]);
}

/** The fixed times of every window the base has, or gains from `schedules` by `now`. */
async function savedWindowsFor(
    pack: ContentPack,
    sources: Pick<SettleSources, "savedWindows">,
    base: Base,
    schedules: Array<EventSchedule>,
    now: Date
): Promise<SavedWindows> {
    const ids = [
        ...base.events.map((progress) => progress.window),
        ...missingScheduledWindows(pack, base, schedules, now),
    ].map((window) => window.id);
    const saved = ids.length > 0 ? await sources.savedWindows(ids) : [];

    return new Map(saved.map((window) => [window.id, window]));
}

/**
 * Points of every alliance the base was in since its last settle, in windows whose claim period
 * can end after it: those it may deliver alliance tiers for. A window the base has still to be
 * paid for counts from its own claim period's end, even when that was before the last settle (a
 * new pack can end claiming earlier, or bring a template back).
 */
function alliancePointsFor(
    pack: ContentPack,
    sources: Pick<SettleSources, "alliancePoints">,
    base: Base,
    savedWindows: SavedWindows
): Promise<Array<AlliancePoints>> {
    const owedSince = base.events
        .filter((progress) => !progress.delivered)
        .flatMap(({ window }) => {
            const template = templateOf(pack, window);
            return template ? [claimEndsAt(template, savedWindows.get(window.id) ?? window)] : [];
        });
    const since = new Date(Math.min(...[base.resourcesAt, ...owedSince].map(Number)));
    const allianceIds = base.memberships
        .filter((stint) => stint.leftAt === null || stint.leftAt > since)
        .map((stint) => stint.allianceId);
    if (allianceIds.length === 0) {
        return Promise.resolve([]);
    }

    return sources.alliancePoints({
        allianceIds: [...new Set(allianceIds)],
        endedSince: addSeconds(since, -maxClaimSeconds(pack)),
        claimableSince: since,
        exceptBaseId: base.id,
    });
}

/** Who is allied at each of `arrivals`: the history of every base that sent one. */
export function alliesAt(
    sources: Pick<SettleSources, "memberships">,
    arrivals: Array<NodeArrival>
): Promise<Allied> {
    return alliesOf(
        sources,
        arrivals.map((arrival) => arrival.baseId)
    );
}

/**
 * Every arrival up to `now` at the nodes where the base has marches without a result, each on the
 * map its march walks on.
 */
export function nodeArrivalsFor(
    sources: Pick<SettleSources, "nodeArrivals">,
    base: Base,
    now: Date
): Promise<Array<NodeArrival>> {
    const nodes = unresolvedTargets(base, (march) =>
        march.nodeId === null ? null : { worldId: march.worldId, nodeId: march.nodeId }
    );

    return nodes.length > 0 ? sources.nodeArrivals(now, nodes) : Promise.resolve([]);
}

/** Who is allied among `baseIds`, at any moment: their membership history. */
async function alliesOf(
    sources: Pick<SettleSources, "memberships">,
    baseIds: Array<string>
): Promise<Allied> {
    const uniqueIds = [...new Set(baseIds)];

    return alliedBy(uniqueIds.length > 1 ? await sources.memberships(uniqueIds) : []);
}

/**
 * The distinct targets (rally ids, or spawns and nodes on their maps) of the base's marches without
 * a result.
 */
function unresolvedTargets<Target extends string | object>(
    base: Base,
    targetOf: (march: March) => Target | null
): Array<Target> {
    const targets = new Map<string, Target>();
    for (const march of base.marches) {
        const target = targetOf(march);
        if (!march.result && target !== null) {
            targets.set(JSON.stringify(target), target);
        }
    }

    return [...targets.values()];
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

    const defender = await sources.base(march.targetBaseId!);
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
 * The defences of one of the base's deployments that its state at `now` depends on, or null if
 * none can have happened yet. With scope `all`, every one by `now`. With `returns`, only those
 * that can change when it comes home by `now`: a fight that wipes it out sends it home one full
 * leg later, so only fights before `now` less a leg matter.
 *
 * The host is replayed to a moment strictly before `now` in `returns` scope, since a leg takes
 * time, and its replay only reads its own marches and other hosts the same way, so every nested
 * replay goes back in time and ends, even when two bases reinforce each other. Only the root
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

    const host = await sources.base(row.hostBaseId);
    if (!host) {
        return null;
    }
    const known =
        host.resourcesAt >= upTo ? host : await settleWith(pack, sources, host, upTo, "returns");
    const hosted = known.reinforcements.find((candidate) => candidate.id === row.id) ?? row;

    return hosted.defences.filter((defence) => defence.at <= upTo);
}
