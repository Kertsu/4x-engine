import { sameBase, type Allied } from "../alliance/alliance.js";
import type { IncomingAttack } from "../attack/incoming-attack.js";
import { getMarch, replaceMarch, type Base, type BuildJob } from "../base/base.js";
import { advanceProduction } from "../base/economy.js";
import { withSlotLevel } from "../building/building-slots.js";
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
import { attackLands } from "./attack-landing.js";
import type { Completion } from "./completion.js";
import { attackLanded, marchArrives, marchReturns, nodeCompletions } from "./march-completions.js";
import {
    reinforcementDefences,
    reinforcementReturns,
    withResolvedDefences,
} from "./reinforcement-returns.js";

/** What a settle needs from outside the base; see settle. */
export type SettleInputs = {
    /** Other bases' arrivals at the spawns this base's marches target, up to `now`. */
    spawnArrivals?: Array<SpawnReplayArrival>;
    /** Deployments and membership history for the spawn timeline and incoming or outgoing rallies. */
    rallies?: RallyReplays;
    /** What this base's deployments fought at their hosts, by deployment id; see settleWith. */
    reinforcementDefences?: ReadonlyMap<string, Array<ReinforcementDefence>>;
    scoutLandings?: Array<ScoutLanding>;
    /**
     * The march ids of the attacks that land in this settle. A march's attack lands once, when its
     * arrival is processed, so a settle leaves every other one alone, however late it is; those
     * of rallies land in any settle past them.
     */
    landing?: ReadonlyArray<string>;
    /** Results of this base's rally marches on other bases, by march id. */
    attackResults?: ReadonlyMap<string, MarchResult>;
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
 * supplied with their deployments and membership history in `rallies`.
 *
 * `attackResults` holds the results of this base's rally marches on other bases, by march id: they
 * depend on the target's state, so the caller works them out (see settleWith). A march of its own
 * gets its result when its arrival is processed (see attackLandedAt). A march on a base without
 * a result stays unresolved; one whose return is due must have one.
 *
 * `reinforcementDefences` are the fights the base's own deployments took part in at their
 * hosts, by deployment id: like attack results, they depend on the host's state, so the caller
 * works them out (see settleWith). Each is reported at its landing; losses come home with the
 * deployment, and a fight that leaves no survivor sends it home empty (see withDefence).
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
            withSavedWindows(
                withResolvedDefences(base, inputs.reinforcementDefences ?? new Map()),
                savedWindows
            ),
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
        ...attackLandings(pack, base, now, inputs),
        ...eventDeliveries(pack, base, now, inputs.alliancePoints ?? []),
        ...(inputs.scoutLandings ?? []).map(({ scout, result }) => ({
            at: scout.arrivesAt,
            apply: (current: Base) =>
                current.id === scout.senderBaseId
                    ? recordScoutResult(pack, current, scout, result)
                    : recordScoutVisit(current, scout),
        })),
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

    for (const build of base.buildQueue.filter((job) => job.endsAt <= now)) {
        due.push({
            at: build.endsAt,
            apply: (current) =>
                recorded(
                    {
                        ...current,
                        buildings: withUpgrade(current.buildings, build),
                        buildQueue: current.buildQueue.filter((job) => job !== build),
                    },
                    build.endsAt,
                    "building.upgraded",
                    { buildingId: build.buildingId, slot: build.slot, level: build.targetLevel }
                ),
        });
    }

    for (const training of base.trainingQueue.filter((job) => job.endsAt <= now)) {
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

    for (const heal of base.healQueue.filter((job) => job.endsAt <= now)) {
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
    for (const research of base.researchQueue.filter((job) => job.endsAt <= now)) {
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

/** `buildings` with the slot `build` upgraded at the level it reached, and the others as they are. */
function withUpgrade(
    buildings: Base["buildings"],
    { buildingId, slot, targetLevel }: BuildJob
): Base["buildings"] {
    return {
        ...buildings,
        [buildingId]: withSlotLevel(buildings[buildingId] ?? [], slot, targetLevel),
    };
}

/** Marches that arrive, leave their node or come home by `now`. */
function marchCompletions(
    pack: ContentPack,
    base: Base,
    now: Date,
    inputs: SettleInputs
): Array<Completion> {
    const {
        spawnArrivals = [],
        rallies,
        attackResults = new Map(),
        nodeArrivals,
        allied = sameBase,
    } = inputs;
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
        attackResult?: MarchResult;
    }
): Array<Completion> {
    const { spawnRows, rallies, attackResult } = inputs;
    const rally = getRallyReplay(rallies, march.rally!.id);
    const turn = rallyTurnaround(pack, rally, rallies.memberships, march.id, now);
    if (!turn && (march.arrivesAt > now || (march.targetBaseId !== null && !attackResult))) {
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
                      const participantBaseIds = rallyParticipantsAt(
                          rally,
                          rallies.memberships,
                          march.arrivesAt
                      ).map(({ baseId }) => baseId);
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
 * Attacks on the base that land by `now`: those of rallies, and a march's when it is one of
 * `landing`. They land after the base's own changes due at the same moment, in arrival order. At
 * one moment rallies come first, since any settle to it lands them, and then marches by id. So
 * every reader lands them in the same order. The sort in dueCompletions is stable, so that order
 * holds.
 */
function attackLandings(
    pack: ContentPack,
    base: Base,
    now: Date,
    { allied = sameBase, rallies, landing = [] }: SettleInputs
): Array<Completion> {
    const lands = (attack: IncomingAttack) =>
        "rallyId" in attack || landing.includes(attack.marchId);

    return base.incoming
        .filter((attack) => !attack.result && attack.arrivesAt <= now && lands(attack))
        .toSorted(
            (left, right) =>
                compareDates(left.arrivesAt, right.arrivesAt) ||
                Number("rallyId" in right) - Number("rallyId" in left) ||
                compareArrivals(left, right)
        )
        .map((attack) => ({
            at: attack.arrivesAt,
            apply: (current) => attackLands(pack, current, attack.marchId, allied, rallies),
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
