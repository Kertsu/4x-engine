import { sameColony, type Allied } from "../alliance/alliance.js";
import { getMarch, replaceMarch, type Colony } from "../colony/colony.js";
import { advanceProduction } from "../colony/economy.js";
import type { ContentPack } from "../content/content-pack.js";
import { withScheduledWindows, type EventSchedule } from "../event/event-schedule.js";
import {
    claimEndsAt,
    deliverEvent,
    emptyProgress,
    templateOf,
    type AlliancePoints,
    type EventProgress,
} from "../event/event.js";
import type { Fact, FactKind } from "../fact/fact.js";
import { recordColonyFact } from "../fact/record-fact.js";
import type { NodeArrival } from "../gather/node.js";
import { activePerks } from "../item/perk.js";
import type { SpawnReplayArrival } from "../map/spawn.js";
import type { MarchResult } from "../march/march-result.js";
import { arrivalOf, type March } from "../march/march.js";
import { dueQuestResets } from "../quest/quest-delivery.js";
import {
    getRallyReplay,
    rallyParticipantsAt,
    rallyStatusAt,
    rallyTurnaround,
    type RallyReplays,
} from "../rally/rally.js";
import type { ReinforcementDefence } from "../reinforcement/reinforcement.js";
import { recordScoutResult, recordScoutVisit } from "../scout/scout-landing.js";
import type { ScoutLanding } from "../scout/scout-repository.js";
import { compareArrivals } from "../shared/arrival-order.js";
import { compareDates } from "../shared/time.js";
import type { Transfer } from "../transfer/transfer.js";
import { attackLands } from "./attack-landing.js";
import type { Completion } from "./completion.js";
import { attackLanded, marchArrives, marchReturns, nodeCompletions } from "./march-completions.js";
import {
    reinforcementDefences,
    reinforcementReturns,
    withResolvedDefences,
} from "./reinforcement-returns.js";
import { transferCompletions } from "./transfer-completions.js";

/** What a settle needs from outside the colony; see settle. */
export type SettleInputs = {
    /** Other colonies' arrivals at the spawns this colony's marches target, up to `now`. */
    spawnArrivals?: Array<SpawnReplayArrival>;
    /** Deployments and membership history for the spawn timeline and incoming or outgoing rallies. */
    rallies?: RallyReplays;
    /** What this colony's deployments fought at their hosts, by deployment id; see settleWith. */
    reinforcementDefences?: ReadonlyMap<string, Array<ReinforcementDefence>>;
    /** Shipments sent or received by this colony; each side settles on its own timeline. */
    transfers?: Array<Transfer>;
    scoutLandings?: Array<ScoutLanding>;
    /** Results of this colony's marches on other colonies, by march id. */
    attackResults?: ReadonlyMap<string, MarchResult>;
    /** Every arrival, up to `now`, at the nodes this colony's marches gather from. */
    nodeArrivals?: Array<NodeArrival>;
    /** Who is on the same side, at nodes and for attacks landing; see alliedBy. */
    allied?: Allied;
    /** Recurring event schedules; their windows that can take facts up to `now` are added. */
    schedules?: Array<EventSchedule>;
    /** Other colonies' points in the alliances this colony was in; see withAllianceWindows. */
    alliancePoints?: Array<AlliancePoints>;
};

/**
 * Lazily brings a colony to `now`: finished jobs are applied in time order, and production runs
 * at the rates in force between them, so a finished build changes rates from its endsAt onward.
 *
 * `spawnArrivals` are other colonies' arrivals at the spawns this colony's marches target, up to
 * `now`. A march's outcome depends on who reached its spawn first, so leaving one out can change
 * results; the colony's own ordinary marches are always included. Rally arrivals must be
 * supplied with their deployments and membership history in `rallies`.
 *
 * `attackResults` holds the results of this colony's marches on other colonies, by march id: they
 * depend on the target's state, so the caller works them out (see settleWith). A march on a
 * colony without one stays unresolved; one whose return is due must have one.
 *
 * `reinforcementDefences` are the fights the colony's own deployments took part in at their
 * hosts, by deployment id: like attack results, they depend on the host's state, so the caller
 * works them out (see settleWith). Each is reported at its landing; losses come home with the
 * deployment, and a fight that leaves no survivor sends it home empty (see withDefence).
 *
 * `nodeArrivals` are every arrival, up to `now`, at the nodes this colony's marches gather from.
 * Without them, marches that have reached a node are left as they are, so re-settling a colony
 * that was settled with them never undoes their progress.
 *
 * `schedules` are the recurring event schedules: the colony gains their windows that end after
 * its last settle and start by `now`, so facts landing in them score.
 *
 * `alliancePoints` are other colonies' points for the alliances this colony was in since its last
 * settle: alliance tiers are delivered by them (with the colony's own) at the claim period's end.
 */
export function settle(
    pack: ContentPack,
    colony: Colony,
    now: Date,
    inputs: SettleInputs = {}
): Colony {
    const alliancePoints = inputs.alliancePoints ?? [];
    let settled = withAllianceWindows(
        pack,
        withScheduledWindows(
            pack,
            withResolvedDefences(colony, inputs.reinforcementDefences ?? new Map()),
            inputs.schedules ?? [],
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
                      rallyStatus: rallyStatusAt(
                          getRallyReplay(rallies, attack.rallyId),
                          rallies.memberships,
                          now
                      ),
                  }
                : attack
        ),
    };
}

/** Every change due by `now`, in time order. */
function dueCompletions(
    pack: ContentPack,
    colony: Colony,
    now: Date,
    inputs: SettleInputs
): Array<Completion> {
    const due: Array<Completion> = [
        ...dueQuestResets(pack, colony.resourcesAt, now),
        ...jobCompletions(pack, colony, now),
        ...marchCompletions(pack, colony, now, inputs),
        ...reinforcementDefences(colony, colony.resourcesAt, now),
        ...reinforcementReturns(pack, colony, now),
        ...attackLandings(pack, colony, now, inputs),
        ...transferCompletions(pack, colony, now, inputs.transfers ?? []),
        ...eventDeliveries(pack, colony, now, inputs.alliancePoints ?? []),
        ...(inputs.scoutLandings ?? []).map(({ scout, result }) => ({
            at: scout.arrivesAt,
            apply: (current: Colony) =>
                current.id === scout.senderColonyId
                    ? recordScoutResult(pack, current, scout, result)
                    : recordScoutVisit(current, scout),
        })),
    ];

    return due.toSorted((left, right) => compareDates(left.at, right.at));
}

/**
 * Build, training, heal and research jobs that have finished by `now`. Builds, training and
 * research record a fact as they finish; heals bring back units the colony had already.
 */
function jobCompletions(pack: ContentPack, colony: Colony, now: Date): Array<Completion> {
    const recorded = (current: Colony, at: Date, kind: FactKind, attributes: Fact["attributes"]) =>
        recordColonyFact(pack, current, { kind, occurredAt: at, attributes });

    const due: Array<Completion> = [];

    for (const build of colony.buildQueue.filter((job) => job.endsAt <= now)) {
        due.push({
            at: build.endsAt,
            apply: (current) =>
                recorded(
                    {
                        ...current,
                        buildings: { ...current.buildings, [build.buildingId]: build.targetLevel },
                        buildQueue: current.buildQueue.filter((job) => job !== build),
                    },
                    build.endsAt,
                    "building.upgraded",
                    { buildingId: build.buildingId, level: build.targetLevel }
                ),
        });
    }

    for (const training of colony.trainingQueue.filter((job) => job.endsAt <= now)) {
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

    for (const heal of colony.healQueue.filter((job) => job.endsAt <= now)) {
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

    // Finished research files no report: it shows on the colony instead.
    for (const research of colony.researchQueue.filter((job) => job.endsAt <= now)) {
        due.push({
            at: research.endsAt,
            apply: (current) =>
                recorded(
                    {
                        ...current,
                        research: {
                            ...current.research,
                            [research.researchId]: research.targetLevel,
                        },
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
    colony: Colony,
    now: Date,
    inputs: SettleInputs
): Array<Completion> {
    const {
        spawnArrivals = [],
        rallies,
        attackResults = new Map(),
        nodeArrivals,
        allied = sameColony,
    } = inputs;
    const due: Array<Completion> = [];

    // The colony's own marches without a result as of the last save, then everyone's rows. A
    // recalled march never arrives, and older own marches come from the rows alone, so a replay
    // of rows with an unneeded prefix pruned (see spawnPruneBefore) can't bring one back.
    const spawnRows = [
        ...colony.marches
            .filter((march) => march.spawnId !== null && !march.result && !march.rally)
            .map(arrivalOf),
        ...spawnArrivals,
    ];

    for (const march of colony.marches) {
        if (march.rally && !march.result) {
            if (rallies) {
                due.push(
                    ...rallyCompletions(pack, march, now, {
                        spawnRows,
                        rallies,
                        attackResult: attackResults.get(march.id),
                    })
                );
            }
            continue;
        }
        const hasArrived = !march.result && march.arrivesAt <= now;

        if (march.nodeId !== null && hasArrived) {
            if (nodeArrivals) {
                due.push(...nodeCompletions(pack, colony, march, now, nodeArrivals, allied));
            }
            continue;
        }

        if (hasArrived) {
            if (march.spawnId !== null) {
                due.push({
                    at: march.arrivesAt,
                    apply: (current) => marchArrives(pack, current, march.id, spawnRows, rallies),
                });
            } else if (attackResults.has(march.id)) {
                const result = attackResults.get(march.id)!;
                due.push({
                    at: march.arrivesAt,
                    apply: (current) => attackLanded(pack, current, march.id, result),
                });
            }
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
        attackResult?: MarchResult;
    }
): Array<Completion> {
    const { spawnRows, rallies, attackResult } = inputs;
    const rally = getRallyReplay(rallies, march.rally!.id);
    const turn = rallyTurnaround(pack, rally, rallies.memberships, march.id, now);
    if (!turn && (march.arrivesAt > now || (march.targetColonyId !== null && !attackResult))) {
        return [];
    }

    const due: Array<Completion> = [
        turn
            ? {
                  at: turn.at,
                  apply: (current) =>
                      replaceMarch(current, {
                          ...march,
                          arrivesAt: turn.at,
                          returnsAt: turn.returnsAt,
                          result: { outcome: "recalled" },
                      }),
              }
            : {
                  at: march.arrivesAt,
                  apply: (current) => {
                      const landed = attackResult
                          ? attackLanded(pack, current, march.id, attackResult)
                          : marchArrives(pack, current, march.id, spawnRows, rallies);
                      const participantColonyIds = rallyParticipantsAt(
                          rally,
                          rallies.memberships,
                          march.arrivesAt
                      ).map(({ colonyId }) => colonyId);
                      return replaceMarch(landed, {
                          ...getMarch(landed, march.id),
                          rally: { ...march.rally!, participantColonyIds },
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
 * Attacks on the colony that land by `now`. They land after the colony's own changes due at the
 * same moment, in arrival order (ties by march id), so every reader lands them in the same order.
 * The sort in dueCompletions is stable, so that order holds.
 */
function attackLandings(
    pack: ContentPack,
    colony: Colony,
    now: Date,
    { allied = sameColony, rallies }: SettleInputs
): Array<Completion> {
    return colony.incoming
        .filter((attack) => !attack.result && attack.arrivesAt <= now)
        .toSorted(compareArrivals)
        .map((attack) => ({
            at: attack.arrivesAt,
            apply: (current) => attackLands(pack, current, attack.marchId, allied, rallies),
        }));
}

/**
 * Event windows whose claim period ends by `now` and whose unclaimed tiers aren't delivered yet.
 * They come after the colony's other changes due at the same moment.
 */
function eventDeliveries(
    pack: ContentPack,
    colony: Colony,
    now: Date,
    alliancePoints: Array<AlliancePoints>
): Array<Completion> {
    return colony.events.flatMap((progress) => {
        const template = templateOf(pack, progress.window);
        if (progress.delivered || !template) {
            return [];
        }

        const at = claimEndsAt(template, progress.window);

        return at <= now
            ? [
                  {
                      at,
                      apply: (current: Colony) =>
                          deliverEvent(pack, current, progress.window.id, alliancePoints),
                  },
              ]
            : [];
    });
}

/**
 * Adds the windows the colony's alliances scored in that it doesn't have yet, so a member with no
 * points of its own still gets the alliance tiers at the claim period's end. Windows whose claim
 * period ended by its last settle were delivered then and are left out.
 */
function withAllianceWindows(
    pack: ContentPack,
    colony: Colony,
    alliancePoints: Array<AlliancePoints>
): Colony {
    const known = new Set(colony.events.map((progress) => progress.window.id));
    const added = new Map<string, EventProgress>();
    for (const { window } of alliancePoints) {
        const template = templateOf(pack, window);
        if (
            template &&
            !known.has(window.id) &&
            claimEndsAt(template, window) > colony.resourcesAt
        ) {
            added.set(window.id, emptyProgress(window));
        }
    }

    return added.size > 0 ? { ...colony, events: [...colony.events, ...added.values()] } : colony;
}
