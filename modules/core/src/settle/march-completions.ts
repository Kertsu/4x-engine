import type { Allied } from "../alliance/alliance.js";
import { getMarch, replaceMarch, type Colony } from "../colony/colony.js";
import { creditResources } from "../colony/economy.js";
import { addItems } from "../colony/inventory.js";
import type { ContentPack, EncounterLevel } from "../content/content-pack.js";
import { recordColonyFact } from "../fact/record-fact.js";
import { replayNode, type NodeArrival, type NodeDefence } from "../gather/node.js";
import { admitWounded, woundedField } from "../hospital/hospital.js";
import { levelOf, replaySpawn, type SpawnReplayArrival } from "../map/spawn.js";
import type { MarchResult } from "../march/march-result.js";
import { nodeArrivalOf, type March } from "../march/march.js";
import type { RallyReplays } from "../rally/rally.js";
import { fileReport } from "../report/report.js";
import { isEmpty, type Amounts } from "../shared/amounts.js";
import { addMilliseconds } from "../shared/time.js";
import type { Completion } from "./completion.js";

/**
 * The outcome on arrival, from replaying every arrival at the spawn (see replaySpawn). Pure, so
 * resolving it once and storing it equals resolving it on read. A win records a `spawn.defeated`
 * fact at the arrival, with the level the march set out against.
 */
export function marchArrives(
    pack: ContentPack,
    colony: Colony,
    marchId: string,
    spawnArrivals: Array<SpawnReplayArrival>,
    rallies?: RallyReplays
): Colony {
    const march = getMarch(colony, marchId);
    const result = replaySpawn(
        pack,
        march.spawnId!,
        spawnArrivals,
        march.arrivesAt,
        rallies
    ).results.get(march.id)!;
    const arrived = replaceMarch(colony, { ...march, result });

    if (!isWin(result) || march.level === null) {
        return arrived;
    }
    return recordColonyFact(pack, arrived, {
        kind: "spawn.defeated",
        occurredAt: march.arrivesAt,
        attributes: { level: march.level },
    });
}

/**
 * An attack on another colony has landed, with the result its defender's side worked out. A win
 * records an `attack.won` fact at the landing.
 */
export function attackLanded(
    pack: ContentPack,
    colony: Colony,
    marchId: string,
    result: MarchResult
): Colony {
    const march = getMarch(colony, marchId);
    const landed = replaceMarch(colony, { ...march, result });

    if (!isWin(result)) {
        return landed;
    }
    return recordColonyFact(pack, landed, {
        kind: "attack.won",
        occurredAt: march.arrivesAt,
        attributes: {},
    });
}

/**
 * Survivors rejoin the colony and some losses may be wounded (see admitWounded); a win adds the
 * encounter level's reward, up to the storage caps, and its items. Files a `march.<outcome>`
 * report dated returnsAt, with the reward actually added (items under `reward.items`, only when
 * some were won). Its id is the march id, so settling the same return twice gives the same report.
 */
export function marchReturns(pack: ContentPack, colony: Colony, marchId: string): Colony {
    const march = getMarch(colony, marchId);
    const result = march.result;
    if (!result) {
        // settleWith resolves every attack a return needs; a plain settle must be given them.
        throw new Error(`march ${march.id} returns without a result`);
    }

    const losses = lossesOf(result);
    const units = { ...colony.units };
    for (const [unitId, count] of Object.entries(march.army)) {
        const survivors = count - (losses[unitId] ?? 0);
        if (survivors > 0) {
            units[unitId] = (units[unitId] ?? 0) + survivors;
        }
    }

    const { colony: home, admitted } = admitWounded(pack, colony, losses);

    const encounterLevel = isWin(result) ? encounterLevelOf(pack, march) : undefined;
    const rallyReward = march.rally ? encounterLevel?.rallyReward : undefined;
    const credit = creditResources(
        pack,
        home,
        rallyReward?.resources ?? encounterLevel?.reward ?? broughtHome(result)
    );
    const wonItems = rallyReward?.items ?? encounterLevel?.items ?? {};
    const items = addItems(colony.items, wonItems);
    const reward = isEmpty(wonItems) ? credit.added : { ...credit.added, items: wonItems };

    const profileColonyIds = [
        ...(march.rally ? (march.rally.participantColonyIds ?? [colony.id]) : []),
        ...(march.targetColonyId ? [march.targetColonyId] : []),
    ];

    const reports = fileReport(colony.reports, {
        id: march.id,
        type: `march.${result.outcome}`,
        at: march.returnsAt,
        ...(profileColonyIds.length > 0 && { profileColonyIds }),
        payload: {
            marchId: march.id,
            ...(march.rally && { rallyId: march.rally.id }),
            spawnId: march.spawnId,
            encounterId: march.encounterId,
            level: march.level,
            targetColonyId: march.targetColonyId,
            nodeId: march.nodeId,
            result,
            reward,
            ...woundedField(admitted),
        },
    });

    const returned = replaceMarch(
        { ...credit.colony, units, items, reports },
        { ...march, returned: true }
    );

    return recordGathered(pack, returned, march, result);
}

/** Records one `resource.gathered` fact per resource a gathering march brought home. */
function recordGathered(pack: ContentPack, colony: Colony, march: March, result: MarchResult) {
    if (result.outcome !== "gathered" || march.nodeId === null) {
        return colony;
    }

    const nodeLevel = pack.map.nodes.find((node) => node.id === march.nodeId)?.level ?? 1;
    let recorded = colony;
    for (const [resourceId, amount] of Object.entries(result.gathered)) {
        if (amount > 0) {
            recorded = recordColonyFact(pack, recorded, {
                kind: "resource.gathered",
                occurredAt: march.returnsAt,
                attributes: { resourceId, amount, nodeLevel },
            });
        }
    }

    return recorded;
}

/** The units a march lost: in its fight, or defending the node it gathered at. */
function lossesOf(result: MarchResult): Amounts {
    if (result.outcome === "fought") {
        return result.attackerLosses;
    }
    if (result.outcome === "gathered") {
        return result.losses;
    }
    return {};
}

function isWin(result: MarchResult): boolean {
    return result.outcome === "fought" && result.winner === "attacker";
}

/** What a march carries home without an encounter reward: loot from a colony, or what it gathered. */
function broughtHome(result: MarchResult): Amounts {
    const loot = isWin(result) && result.outcome === "fought" ? (result.loot ?? {}) : {};
    const gathered = result.outcome === "gathered" ? result.gathered : {};

    return { ...loot, ...gathered };
}

function encounterLevelOf(pack: ContentPack, march: March): EncounterLevel | undefined {
    if (march.spawnId === null) {
        return undefined;
    }

    const spawn = pack.map.spawns.find((candidate) => candidate.id === march.spawnId);
    return spawn && levelOf(pack, spawn);
}

/**
 * Files the holder's `march.attacked` report for a fight it defended on a node, dated the fight.
 * Its id is the attacker's march id. A gathering march is replayed on every settle, so a report
 * already filed is kept as it is (with its read flag).
 */
function marchAttacked(colony: Colony, march: March, defence: NodeDefence): Colony {
    if (colony.reports.some((report) => report.id === defence.attackerMarchId)) {
        return colony;
    }

    const reports = fileReport(colony.reports, {
        id: defence.attackerMarchId,
        type: "march.attacked",
        at: defence.at,
        profileColonyIds: [defence.attackerColonyId],
        payload: {
            marchId: march.id,
            attackerColonyId: defence.attackerColonyId,
            nodeId: march.nodeId,
            result: defence.result,
            lost: defence.lost,
        },
    });

    return { ...colony, reports };
}

/**
 * A node march that has arrived: replays its node to `now` (see replayNode). If it has left, its
 * result is final and its return is due one leg later; if it is still there, its returnsAt is
 * updated to the current estimate.
 */
export function nodeCompletions(
    pack: ContentPack,
    colony: Colony,
    march: March,
    now: Date,
    otherArrivals: Array<NodeArrival>,
    allied: Allied
): Array<Completion> {
    // Own rows first, so a recall not yet saved anywhere else wins the de-duplication. Only
    // marches without a result: older ones come from the rows alone (see nodePruneBefore).
    const ownArrivals = colony.marches
        .filter((candidate) => candidate.nodeId !== null && !candidate.result)
        .map((candidate) => nodeArrivalOf(colony.id, candidate));
    const state = replayNode(pack, march.nodeId!, [...ownArrivals, ...otherArrivals], now, allied);
    const legMs = march.arrivesAt.getTime() - march.startedAt.getTime();

    const attacked: Array<Completion> = state.defences
        .filter((defence) => defence.marchId === march.id)
        .map((defence) => ({
            at: defence.at,
            apply: (current) => marchAttacked(current, march, defence),
        }));

    const visit = state.visits.get(march.id);
    if (!visit) {
        const departsAt = state.occupant?.marchId === march.id ? state.occupant.departsAt : now;
        const returnsAt = addMilliseconds(departsAt, legMs);

        return [
            ...attacked,
            {
                at: march.arrivesAt,
                apply: (current) => replaceMarch(current, { ...march, returnsAt }),
            },
        ];
    }

    const left: March = {
        ...march,
        result: visit.result,
        returnsAt: addMilliseconds(visit.departsAt, legMs),
    };
    const due: Array<Completion> = [
        ...attacked,
        { at: visit.departsAt, apply: (current) => replaceMarch(current, left) },
    ];

    if (left.returnsAt <= now) {
        due.push({ at: left.returnsAt, apply: (current) => marchReturns(pack, current, march.id) });
    }

    return due;
}
