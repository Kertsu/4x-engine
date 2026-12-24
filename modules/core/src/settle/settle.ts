import { sameBase, type Allied } from "../alliance/alliance.js";
import { getMarch, replaceMarch, type Base } from "../base/base.js";
import { advanceProduction } from "../base/economy.js";
import { finishedJobs, withFinishedBuild, withFinishedResearch } from "../base/finished-levels.js";
import type { ContentPack } from "../content/content-pack.js";
import {
    withScheduledWindows,
    type EventSchedule,
    type SavedWindows,
} from "../event/event-schedule.js";
import {
    claimEndsAt,
    deliverEvent,
    emptyProgress,
    templateOf,
    type AlliancePoints,
    type EventProgress,
} from "../event/event.js";
import type { Fact, FactKind } from "../fact/fact.js";
import { recordBaseFact } from "../fact/record-fact.js";
import type { NodeArrival } from "../gather/node.js";
import { activePerks } from "../item/perk.js";
import type { SpawnReplayArrival } from "../map/spawn.js";
import { arrivalOf, type March } from "../march/march.js";
import { dueQuestResets } from "../quest/quest-delivery.js";
import {
    getRallyReplay,
    rallyLandingParticipants,
    rallyStatusAt,
    rallyTurnaround,
    turnedMarch,
    type RallyReplays,
} from "../rally/rally.js";
import { compareDates } from "../shared/time.js";
import { attackLands } from "./attack-landing.js";
import type { Completion } from "./completion.js";
import { marchArrives, marchReturns, nodeCompletions } from "./march-completions.js";
import { reinforcementDefences, reinforcementReturns } from "./reinforcement-returns.js";

/** What a settle needs from outside the base; see settle. */
export type SettleInputs = {
    /** Other bases' arrivals at the spawns this base's marches target, up to `now`. */
    spawnArrivals?: Array<SpawnReplayArrival>;
    /** The rallies of the spawn timeline, and the incoming and outgoing ones. */
    rallies?: RallyReplays;
    /**
     * The attack that lands in this settle, a march's or a rally's, by its arrival's id. Each lands
     * once, when that is processed, so a settle leaves every other one alone, however late it is.
     */
    landing?: string;
    /** Every arrival, up to `now`, at the nodes this base's marches gather from. */
    nodeArrivals?: Array<NodeArrival>;
    /** Who is on the same side, at nodes and for attacks landing; see alliedBy. */
    allied?: Allied;
    /** Recurring event schedules; their windows that can take facts up to `now` are added. */
    schedules?: Array<EventSchedule>;
    /** The fixed times of the base's windows and of those `schedules` add. */
    savedWindows?: SavedWindows;
    /** Other bases' points in the alliances this base was in; see withAllianceWindows. */
    alliancePoints?: Array<AlliancePoints>;
};

/**
 * Lazily brings a base to `now`: finished jobs are applied in time order, and production runs
 * at the rates in force between them, so a finished build changes rates from its endsAt onward.
 *
 * `spawnArrivals` are other bases' arrivals at the spawns this base's marches target, up to
 * `now`. A march's outcome depends on who reached its spawn first, so leaving one out can change
 * results; the base's own ordinary marches are always included. Rally arrivals must be
 * supplied with their deployments and saved rosters in `rallies`.
 *
 * A march on another base, alone or in a rally, gets its result when its arrival is processed, and
 * so do the base's troops at a host that was attacked (see attackLandedAt). Until then such a march
 * stays unresolved; one whose return is due must have a result.
 *
 * `nodeArrivals` are every arrival, up to `now`, at the nodes this base's marches gather from.
 * Without them, marches that have reached a node are left as they are, so re-settling a base
 * that was settled with them never undoes their progress.
 *
 * `schedules` are the recurring event schedules: the base gains their windows that end after
 * its last settle and start by `now`, so facts landing in them score. A window in `savedWindows`
 * has its times from there.
 *
 * `alliancePoints` are other bases' points for the alliances this base was in since its last
 * settle: alliance tiers are delivered by them (with the base's own) at the claim period's end.
 */
export function settle(pack: ContentPack, base: Base, now: Date, inputs: SettleInputs = {}): Base {
    const { schedules = [], savedWindows = new Map(), alliancePoints = [] } = inputs;
    let settled = withAllianceWindows(
        pack,
        withScheduledWindows(
            pack,
            withSavedWindows(base, savedWindows),
            { schedules, savedWindows },
            now
        ),
        alliancePoints
    );

    for (const completion of dueCompletions(pack, settled, now, inputs)) {
        const produced =
            completion.at > settled.resourcesAt
                ? advanceProduction(pack, settled, completion.at)
                : settled;
        settled = completion.apply(produced);
    }

    if (now > settled.resourcesAt) {
        settled = advanceProduction(pack, settled, now);
    }

    const questProgress = settled.questProgress.filter(
        ({ periodEnd }) => periodEnd === null || periodEnd > now
    );
    if (questProgress.length !== settled.questProgress.length) {
        settled = { ...settled, questProgress };
    }

    // Nothing in a settle reads perks, so expired ones can go; every save settles first.
    if (settled.perks.some((perk) => perk.endsAt <= now)) {
        settled = { ...settled, perks: activePerks(settled, now) };
    }

    const { rallies } = inputs;
    if (!rallies || !settled.incoming.some((attack) => "rallyId" in attack && !attack.result)) {
        return settled;
    }
    return {
        ...settled,
        incoming: settled.incoming.map((attack) =>
            "rallyId" in attack && !attack.result
                ? {
                      ...attack,
                      rallyStatus: rallyStatusAt(getRallyReplay(rallies, attack.rallyId), now),
                  }
                : attack
        ),
    };
}

/** Every change due by `now`, in time order. */
function dueCompletions(
    pack: ContentPack,
    base: Base,
    now: Date,
    inputs: SettleInputs
): Array<Completion> {
    const due: Array<Completion> = [
        ...dueQuestResets(pack, base.resourcesAt, now),
        ...jobCompletions(pack, base, now),
        ...marchCompletions(pack, base, now, inputs),
        ...reinforcementDefences(base, base.resourcesAt, now),
        ...reinforcementReturns(pack, base, now),
        ...attackLanding(pack, base, now, inputs),
        ...eventDeliveries(pack, base, now, inputs.alliancePoints ?? []),
    ];

    return due.toSorted((left, right) => compareDates(left.at, right.at));
}

/**
 * Build, training, heal and research jobs that have finished by `now`. Builds, training and
 * research record a fact as they finish; heals bring back units the base had already.
 */
function jobCompletions(pack: ContentPack, base: Base, now: Date): Array<Completion> {
    const recorded = (current: Base, at: Date, kind: FactKind, attributes: Fact["attributes"]) =>
        recordBaseFact(pack, current, { kind, occurredAt: at, attributes });

    const due: Array<Completion> = [];

    for (const build of finishedJobs(base.buildQueue, now)) {
        due.push({
            at: build.endsAt,
            apply: (current) =>
                recorded(
                    {
                        ...current,
                        buildings: withFinishedBuild(current.buildings, build),
                        buildQueue: current.buildQueue.filter((job) => job !== build),
                    },
                    build.endsAt,
                    "building.upgraded",
                    { buildingId: build.buildingId, slot: build.slot, level: build.targetLevel }
                ),
        });
    }

    for (const training of finishedJobs(base.trainingQueue, now)) {
        due.push({
            at: training.endsAt,
            apply: (current) =>
                recorded(
                    {
                        ...current,
                        units: {
                            ...current.units,
                            [training.unitId]:
                                (current.units[training.unitId] ?? 0) + training.count,
                        },
                        trainingQueue: current.trainingQueue.filter((job) => job !== training),
                    },
                    training.endsAt,
                    "unit.trained",
                    { unitId: training.unitId, count: training.count }
                ),
        });
    }

    for (const heal of finishedJobs(base.healQueue, now)) {
        due.push({
            at: heal.endsAt,
            apply: (current) => ({
                ...current,
                units: {
                    ...current.units,
                    [heal.unitId]: (current.units[heal.unitId] ?? 0) + heal.count,
                },
                healQueue: current.healQueue.filter((job) => job !== heal),
            }),
        });
    }

    // Finished research files no report: it shows on the base instead.
    for (const research of finishedJobs(base.researchQueue, now)) {
        due.push({
            at: research.endsAt,
            apply: (current) =>
                recorded(
                    {
                        ...current,
                        research: withFinishedResearch(current.research, research),
                        researchQueue: current.researchQueue.filter((job) => job !== research),
                    },
                    research.endsAt,
                    "research.completed",
                    { researchId: research.researchId, level: research.targetLevel }
                ),
        });
    }

    return due;
}

/** Marches that arrive, leave their node or come home by `now`. */
function marchCompletions(
    pack: ContentPack,
    base: Base,
    now: Date,
    inputs: SettleInputs
): Array<Completion> {
    const { spawnArrivals = [], rallies, nodeArrivals, allied = sameBase } = inputs;
    const due: Array<Completion> = [];

    // The base's own marches without a result as of the last save, then everyone's rows. A
    // recalled march never arrives, and older own marches come from the rows alone, so a replay
    // of rows with an unneeded prefix pruned (see spawnPruneBefore) can't bring one back.
    const spawnRows = [
        ...base.marches
            .filter((march) => march.spawnId !== null && !march.result && !march.rally)
            .map(arrivalOf),
        ...spawnArrivals,
    ];

    for (const march of base.marches) {
        if (march.rally && !march.result) {
            if (rallies) {
                due.push(...rallyCompletions(pack, march, now, { spawnRows, rallies }));
            }
            continue;
        }
        const hasArrived = !march.result && march.arrivesAt <= now;

        if (march.nodeId !== null && hasArrived) {
            if (nodeArrivals) {
                due.push(...nodeCompletions(pack, base, march, now, nodeArrivals, allied));
            }
            continue;
        }

        // A march on a base gets its result from its own arrival instead (see attackLandedAt).
        if (hasArrived && march.spawnId !== null) {
            due.push({
                at: march.arrivesAt,
                apply: (current) => marchArrives(pack, current, march.id, spawnRows, rallies),
            });
        }

        if (!march.returned && march.returnsAt <= now) {
            due.push({
                at: march.returnsAt,
                apply: (current) => marchReturns(pack, current, march.id),
            });
        }
    }

    return due;
}

function rallyCompletions(
    pack: ContentPack,
    march: March,
    now: Date,
    inputs: {
        spawnRows: Array<SpawnReplayArrival>;
        rallies: RallyReplays;
    }
): Array<Completion> {
    const { spawnRows, rallies } = inputs;
    const rally = getRallyReplay(rallies, march.rally!.id);
    const turn = rallyTurnaround(pack, rally, march.id, now);
    // One that lands on a base gets its result from its arrival instead (see attackLandedAt).
    if (!turn && (march.arrivesAt > now || march.targetBaseId !== null)) {
        return [];
    }

    const due: Array<Completion> = [
        turn
            ? {
                  at: turn.at,
                  apply: (current) => replaceMarch(current, turnedMarch(march, turn)),
              }
            : {
                  at: march.arrivesAt,
                  apply: (current) => {
                      const landed = marchArrives(pack, current, march.id, spawnRows, rallies);
                      const participantBaseIds = rallyLandingParticipants(rally).map(
                          ({ baseId }) => baseId
                      );
                      return replaceMarch(landed, {
                          ...getMarch(landed, march.id),
                          rally: { ...march.rally!, participantBaseIds },
                      });
                  },
              },
    ];
    const returnsAt = turn?.returnsAt ?? march.returnsAt;
    if (returnsAt <= now) {
        due.push({ at: returnsAt, apply: (current) => marchReturns(pack, current, march.id) });
    }
    return due;
}

/**
 * The attack on the base that lands in this settle (see SettleInputs.landing), after the base's own
 * changes due at the same moment. Every other attack of that moment lands in a settle of its own,
 * in the order of the list of arrivals. The sort in dueCompletions is stable, so that order holds.
 */
function attackLanding(
    pack: ContentPack,
    base: Base,
    now: Date,
    { allied = sameBase, rallies, landing }: SettleInputs
): Array<Completion> {
    return base.incoming
        .filter(({ marchId, arrivesAt }) => marchId === landing && arrivesAt <= now)
        .map(({ marchId, arrivesAt }) => ({
            at: arrivesAt,
            apply: (current) => attackLands(pack, current, marchId, allied, rallies),
        }));
}

/**
 * Event windows whose claim period ends by `now` and whose unclaimed tiers aren't delivered yet.
 * They come after the base's other changes due at the same moment.
 */
function eventDeliveries(
    pack: ContentPack,
    base: Base,
    now: Date,
    alliancePoints: Array<AlliancePoints>
): Array<Completion> {
    return base.events.flatMap((progress) => {
        const template = templateOf(pack, progress.window);
        if (progress.delivered || !template) {
            return [];
        }

        const at = claimEndsAt(template, progress.window);

        return at <= now
            ? [
                  {
                      at,
                      apply: (current: Base) =>
                          deliverEvent(pack, current, progress.window.id, alliancePoints),
                  },
              ]
            : [];
    });
}

/** Gives the base's windows the times that were saved for them. */
function withSavedWindows(base: Base, savedWindows: SavedWindows): Base {
    if (!base.events.some(({ window }) => savedWindows.has(window.id))) {
        return base;
    }

    return {
        ...base,
        events: base.events.map((progress) => ({
            ...progress,
            window: savedWindows.get(progress.window.id) ?? progress.window,
        })),
    };
}

/**
 * Adds the windows the base's alliances scored in that it doesn't have yet, so a member with no
 * points of its own still gets the alliance tiers at the claim period's end. Windows whose claim
 * period ended by its last settle were delivered then and are left out.
 */
function withAllianceWindows(
    pack: ContentPack,
    base: Base,
    alliancePoints: Array<AlliancePoints>
): Base {
    const known = new Set(base.events.map((progress) => progress.window.id));
    const added = new Map<string, EventProgress>();
    for (const { window } of alliancePoints) {
        const template = templateOf(pack, window);
        if (template && !known.has(window.id) && claimEndsAt(template, window) > base.resourcesAt) {
            added.set(window.id, emptyProgress(window));
        }
    }

    return added.size > 0 ? { ...base, events: [...base.events, ...added.values()] } : base;
}
