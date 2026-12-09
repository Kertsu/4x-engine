import { ColonyErrors, QueueErrors } from "../colony/colony-errors.js";
import type { Colony } from "../colony/colony.js";
import { grantsAt } from "../colony/grants.js";
import { deductItems, deductResources } from "../colony/inventory.js";
import { requireLevels } from "../colony/requirements.js";
import type { ContentPack, ResearchDef } from "../content/content-pack.js";
import { settle } from "../settle/settle.js";
import { addSeconds } from "../shared/time.js";
import { ResearchErrors } from "./research-errors.js";

/**
 * Starts the next level of a research on a settled colony: validates, deducts, queues.
 *
 * Throws `UNKNOWN_RESEARCH`, `RESEARCH_BUSY` when every research queue is taken,
 * `ALREADY_QUEUED`, `MAX_LEVEL_REACHED`, `PREREQUISITE_NOT_MET`, and `INSUFFICIENT_RESOURCES` or
 * `INSUFFICIENT_ITEMS`.
 */
export function startResearch(
    pack: ContentPack,
    colony: Colony,
    researchId: string,
    now: Date
): Colony {
    const settled = settle(pack, colony, now);
    const research = getResearch(pack, researchId);

    if (settled.researchQueue.length >= grantsAt(pack, settled, now).researchQueues) {
        throw ResearchErrors.RESEARCH_BUSY();
    }
    if (settled.researchQueue.some((job) => job.researchId === researchId)) {
        throw QueueErrors.ALREADY_QUEUED(`${researchId} is already being researched`);
    }

    const targetLevel = (settled.research[researchId] ?? 0) + 1;
    const level = research.levels[targetLevel - 1];
    if (!level) {
        throw ColonyErrors.MAX_LEVEL_REACHED();
    }

    requireLevels(settled, level.requires);

    return {
        ...settled,
        resources: deductResources(settled.resources, level.cost),
        items: deductItems(settled.items, level.itemCost),
        researchQueue: [
            ...settled.researchQueue,
            {
                researchId,
                targetLevel,
                startedAt: now,
                endsAt: addSeconds(now, level.researchSeconds),
            },
        ],
    };
}

/** Throws `UNKNOWN_RESEARCH` for a research the pack doesn't have. */
function getResearch(pack: ContentPack, researchId: string): ResearchDef {
    const research = pack.research.find((candidate) => candidate.id === researchId);

    if (!research) {
        throw ResearchErrors.UNKNOWN_RESEARCH(`unknown research "${researchId}"`);
    }

    return research;
}
