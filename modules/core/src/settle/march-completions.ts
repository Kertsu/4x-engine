import { getMarch, replaceMarch, type Base } from "../base/base.js";
import { creditResources } from "../base/economy.js";
import { addItems } from "../base/inventory.js";
import type { ContentPack, EncounterLevel } from "../content/content-pack.js";
import { recordBaseFact } from "../fact/record-fact.js";
import { admitWounded, woundedField } from "../hospital/hospital.js";
import { levelOf } from "../map/spawn.js";
import { isWin } from "../march/march-landing.js";
import type { MarchResult } from "../march/march-result.js";
import { marchLosses, type March } from "../march/march.js";
import { fileReport } from "../report/report.js";
import { isEmpty, type Amounts } from "../shared/amounts.js";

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
        // It comes with the march's arrival, and no base is settled past one that is due.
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
