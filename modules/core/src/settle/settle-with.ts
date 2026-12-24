import { alliedBy, type Allied, type Membership } from "../alliance/alliance.js";
import type { Base } from "../base/base.js";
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
import type { March } from "../march/march.js";
import type { Rally, RallyReplays } from "../rally/rally.js";
import { addSeconds } from "../shared/time.js";
import { settle, type SettleInputs } from "./settle.js";

/** Where settleWith reads what several bases share. The application backs it with repositories. */
export type SettleSources = {
    /** Arrivals at the given spawns, each on its world's map, at or before `upTo`. */
    spawnArrivals(upTo: Date, points: Array<SpawnPoint>): Promise<Array<SpawnReplayArrival>>;
    /**
     * The rallies and their join rows for arrivals or still-outbound deployments, with the saved
     * roster of each that has launched by the time settled to.
     */
    rallies(ids: Array<string>): Promise<Array<Rally>>;
    /** Arrivals at the given nodes, each on its world's map, at or before `upTo`. */
    nodeArrivals(upTo: Date, points: Array<NodePoint>): Promise<Array<NodeArrival>>;
    /** Every alliance stint, past or current, of the given bases. */
    memberships(baseIds: Array<string>): Promise<Array<Membership>>;
    /** The recurring event schedules for the world, so its bases' facts can score in them. */
    eventSchedules(worldId: string): Promise<Array<EventSchedule>>;
    /** The windows among `ids` whose times are fixed; see SavedWindows. */
    savedWindows(ids: Array<string>): Promise<Array<EventWindow>>;
    /** Alliances' event points, per window; see EventRepository.alliancePoints. */
    alliancePoints(query: AlliancePointsQuery): Promise<Array<AlliancePoints>>;
};

/**
 * Settles a base to `now` with everything its marches need besides the base: arrivals at the
 * spawns and nodes they target, and the rallies they are in. No other base is read: what a march
 * or a rally does to another base, and what the base's troops fought at a host, is saved for
 * everybody in it when its arrival is processed (see attackLandedAt).
 *
 * `landing` is the attack on the base that lands in this settle, by its arrival's id (see
 * SettleInputs.landing).
 *
 * The base also gains the windows of its home world's event schedules that facts up to `now` can
 * score in, and other bases' points for its alliances since its last settle, whose claim periods
 * may end by `now`.
 */
export async function settleWith(
    pack: ContentPack,
    sources: SettleSources,
    base: Base,
    now: Date,
    { landing }: Pick<SettleInputs, "landing"> = {}
): Promise<Base> {
    // Only once the base's march is there: until then it needs nothing of who reached the spawn.
    const spawns = unresolvedTargets(base, (march) =>
        march.spawnId === null || march.arrivesAt > now
            ? null
            : { worldId: march.worldId, spawnId: march.spawnId }
    );
    const spawnArrivals = spawns.length > 0 ? await sources.spawnArrivals(now, spawns) : [];
    const rallyIds = [
        ...unresolvedTargets(base, (march) => march.rally?.id ?? null),
        ...base.incoming.flatMap((attack) =>
            !attack.result && "rallyId" in attack ? [attack.rallyId] : []
        ),
    ];
    const rallies = await rallyReplaysFor(sources, spawnArrivals, rallyIds);

    const nodeArrivals = await nodeArrivalsFor(sources, base, now);

    // Allies at the nodes, and an attacker that may have become one before landing.
    const attackerIds = base.incoming
        .filter(({ marchId }) => marchId === landing)
        .map(({ attackerBaseId }) => attackerBaseId);
    const allied = await alliesOf(sources, [
        base.id,
        ...attackerIds,
        ...nodeArrivals.map((arrival) => arrival.baseId),
    ]);

    const schedules = await sources.eventSchedules(base.homeWorldId);
    // In this order: a window finalised between the two reads then still counts its frozen totals.
    const savedWindows = await savedWindowsFor(pack, sources, base, schedules, now);
    const alliancePoints = await alliancePointsFor(pack, sources, base, savedWindows);

    return settle(pack, base, now, {
        spawnArrivals,
        rallies,
        landing,
        nodeArrivals,
        allied,
        schedules,
        savedWindows,
        alliancePoints,
    });
}

/** The rallies in the spawn timeline, and any others being settled. */
async function rallyReplaysFor(
    sources: Pick<SettleSources, "rallies">,
    arrivals: Array<SpawnReplayArrival>,
    pendingRallyIds: Array<string>
): Promise<RallyReplays> {
    const ids = new Set(pendingRallyIds);
    for (const arrival of arrivals) {
        if ("rallyId" in arrival) {
            ids.add(arrival.rallyId);
        }
    }
    const rallies = ids.size > 0 ? await sources.rallies([...ids]) : [];
    return new Map(rallies.map((rally) => [rally.id, rally]));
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
