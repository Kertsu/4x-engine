import type { Allied } from "../alliance/alliance.js";
import { getMarch, replaceMarch, type Base } from "../base/base.js";
import { creditResources } from "../base/economy.js";
import { addItems } from "../base/inventory.js";
import type { Army } from "../combat/combat.js";
import type { ContentPack, EncounterLevel } from "../content/content-pack.js";
import { recordBaseFact } from "../fact/record-fact.js";
import { replayNode, type NodeArrival, type NodeDefence } from "../gather/node.js";
import { admitWounded, woundedField } from "../hospital/hospital.js";
import { levelOf, replaySpawn, type SpawnReplayArrival } from "../map/spawn.js";
import type { MarchResult } from "../march/march-result.js";
import { marchLosses, nodeArrivalOf, type March } from "../march/march.js";
import type { RallyReplays } from "../rally/rally.js";
import { fileReport } from "../report/report.js";
import { isEmpty, total, type Amounts } from "../shared/amounts.js";
import { addMilliseconds } from "../shared/time.js";
import type { Completion } from "./completion.js";

/**
 * The outcome on arrival, from replaying every arrival at the spawn on the march's map (see
 * replaySpawn). Pure, so
 * resolving it once and storing it equals resolving it on read. A win records a `spawn.defeated`
 * fact at the arrival, with the level the march set out against.
 */
export function marchArrives(
    pack: ContentPack,
    base: Base,
    marchId: string,
    spawnArrivals: Array<SpawnReplayArrival>,
    rallies?: RallyReplays
): Base {
    const march = getMarch(base, marchId);
    const result = replaySpawn(
        pack,
        { worldId: march.worldId, spawnId: march.spawnId! },
        spawnArrivals,
        march.arrivesAt,
        rallies
    ).results.get(march.id)!;
    const arrived = replaceMarch(base, { ...march, result });

    if (!isWin(result) || march.level === null) {
        return arrived;
    }
    return recordBaseFact(pack, arrived, {
        kind: "spawn.defeated",
        occurredAt: march.arrivesAt,
        attributes: { level: march.level },
    });
}

/**
 * An attack on another base has landed, with the result its defender's side worked out. A win
 * records an `attack.won` fact at the landing.
 */
export function attackLanded(
    pack: ContentPack,
    base: Base,
    marchId: string,
    result: MarchResult
): Base {
    const march = getMarch(base, marchId);
    const landed = replaceMarch(base, { ...march, result });

    if (!isWin(result)) {
        return landed;
    }
    return recordBaseFact(pack, landed, {
        kind: "attack.won",
        occurredAt: march.arrivesAt,
        attributes: {},
    });
}

/**
 * Survivors rejoin the base and some losses may be wounded (see admitWounded); a win adds the
 * encounter level's reward, up to the storage caps, and its items. Files a `march.<outcome>`
 * report dated returnsAt, with the reward actually added (items under `reward.items`, only when
 * some were won). Its id is the march id, so settling the same return twice gives the same report.
 */
export function marchReturns(pack: ContentPack, base: Base, marchId: string): Base {
    const march = getMarch(base, marchId);
    const result = march.result;
    if (!result) {
        // settleWith resolves every rally's attack a return needs; a plain settle must be given
        // them. A march's own is resolved by its arrival, and no base is settled past that.
        throw new Error(`march ${march.id} returns without a result`);
    }

    const losses = marchLosses(march);
    const units = { ...base.units };
    for (const [unitId, count] of Object.entries(march.army)) {
        const survivors = count - (losses[unitId] ?? 0);
        if (survivors > 0) {
            units[unitId] = (units[unitId] ?? 0) + survivors;
        }
    }

    const { base: home, admitted } = admitWounded(pack, base, losses);

    const encounterLevel = isWin(result) ? encounterLevelOf(pack, march) : undefined;
    const rallyReward = march.rally ? encounterLevel?.rallyReward : undefined;
    const credit = creditResources(
        pack,
        home,
        rallyReward?.resources ?? encounterLevel?.reward ?? broughtHome(result)
    );
    const wonItems = rallyReward?.items ?? encounterLevel?.items ?? {};
    const items = addItems(base.items, wonItems);
    const reward = isEmpty(wonItems) ? credit.added : { ...credit.added, items: wonItems };

    const profileBaseIds = [
        ...(march.rally ? (march.rally.participantBaseIds ?? [base.id]) : []),
        ...(march.targetBaseId ? [march.targetBaseId] : []),
    ];

    const reports = fileReport(base.reports, {
        id: march.id,
        type: `march.${result.outcome}`,
        at: march.returnsAt,
        ...(profileBaseIds.length > 0 && { profileBaseIds }),
        payload: {
            marchId: march.id,
            ...(march.rally && { rallyId: march.rally.id }),
            spawnId: march.spawnId,
            encounterId: march.encounterId,
            level: march.level,
            targetBaseId: march.targetBaseId,
            nodeId: march.nodeId,
            result,
            reward,
            ...woundedField(admitted),
        },
    });

    const returned = replaceMarch(
        { ...credit.base, units, items, reports },
        { ...march, returned: true }
    );

    return recordGathered(pack, returned, march, result);
}

/** Records one `resource.gathered` fact per resource a gathering march brought home. */
function recordGathered(pack: ContentPack, base: Base, march: March, result: MarchResult) {
    if (result.outcome !== "gathered" || march.nodeId === null) {
        return base;
    }

    const nodeLevel = pack.map.nodes.find((node) => node.id === march.nodeId)?.level ?? 1;
    let recorded = base;
    for (const [resourceId, amount] of Object.entries(result.gathered)) {
        if (amount > 0) {
            recorded = recordBaseFact(pack, recorded, {
                kind: "resource.gathered",
                occurredAt: march.returnsAt,
                attributes: { resourceId, amount, nodeLevel },
            });
        }
    }

    return recorded;
}

function isWin(result: MarchResult): boolean {
    return result.outcome === "fought" && result.winner === "attacker";
}

/** What a march carries home without an encounter reward: loot from a base, or what it gathered. */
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
 * Its id is the attacker's march id.
 */
function marchAttacked(base: Base, march: March, defence: NodeDefence): Base {
    const reports = fileReport(base.reports, {
        id: defence.attackerMarchId,
        type: "march.attacked",
        at: defence.at,
        profileBaseIds: [defence.attackerBaseId],
        payload: {
            marchId: march.id,
            attackerBaseId: defence.attackerBaseId,
            nodeId: march.nodeId,
            result: defence.result,
            lost: defence.lost,
        },
    });

    return { ...base, reports };
}

/**
 * A gathering march with the fights it reports now and what it has lost on its node. What is empty
 * is left out, so a march with nothing new stays as it is and its row isn't written again.
 */
function withFights(march: March, defences: Array<NodeDefence>, losses: Army): March {
    const { losses: _, ...gather } = march.gather!;
    const reportedAttackIds = [
        ...(gather.reportedAttackIds ?? []),
        ...defences.map((defence) => defence.attackerMarchId),
    ];

    return {
        ...march,
        gather: {
            ...gather,
            ...(reportedAttackIds.length > 0 && { reportedAttackIds }),
            ...(!isEmpty(losses) && { losses }),
        },
    };
}

/**
 * A node march that has arrived: replays its node to `now` (see replayNode). If it has left, its
 * result is final and its return is due one leg later; if it is still there, its returnsAt is
 * updated to the current estimate.
 *
 * A gathering march is replayed from its arrival on every settle, so it keeps which fights it has
 * reported. The time of the fight can't tell: an attacker doesn't lock the holder's base, so the
 * holder may have settled past a fight before the attacker's arrival row was committed.
 */
export function nodeCompletions(
    pack: ContentPack,
    base: Base,
    march: March,
    now: Date,
    otherArrivals: Array<NodeArrival>,
    allied: Allied
): Array<Completion> {
    // Own rows first, so a recall not yet saved anywhere else wins the de-duplication. Only
    // marches without a result: older ones come from the rows alone (see nodePruneBefore).
    const ownArrivals = base.marches
        .filter((candidate) => candidate.nodeId !== null && !candidate.result)
        .map((candidate) => nodeArrivalOf(base.id, candidate));
    const state = replayNode(
        pack,
        { worldId: march.worldId, nodeId: march.nodeId! },
        [...ownArrivals, ...otherArrivals],
        now,
        allied
    );
    const legMs = march.arrivesAt.getTime() - march.startedAt.getTime();

    const reportedAttackIds = march.gather!.reportedAttackIds ?? [];
    const unreported = state.defences.filter(
        (defence) =>
            defence.marchId === march.id && !reportedAttackIds.includes(defence.attackerMarchId)
    );
    const attacked: Array<Completion> = unreported.map((defence) => ({
        at: defence.at,
        apply: (current) => marchAttacked(current, march, defence),
    }));

    const visit = state.visits.get(march.id);
    if (!visit) {
        const occupant = state.occupant?.marchId === march.id ? state.occupant : null;
        const returnsAt = addMilliseconds(occupant?.departsAt ?? now, legMs);
        // A server whose clock is behind replays the node to before the last save, which may have
        // known a later fight. Losses only add up, so of the two counts the higher is the later.
        const saved = marchLosses(march);
        const replayed = occupant?.losses ?? saved;
        const losses = now >= base.resourcesAt || total(replayed) > total(saved) ? replayed : saved;
        // Once it has left, its result keeps it from being replayed, so nothing needs noting then.
        const gathering = withFights(march, unreported, losses);

        return [
            ...attacked,
            {
                at: march.arrivesAt,
                apply: (current) => replaceMarch(current, { ...gathering, returnsAt }),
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
