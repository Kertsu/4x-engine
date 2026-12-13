import {
    claimQuestStep,
    questStatuses,
    type Clock,
    type ContentPack,
    type Repositories,
    type UnitOfWork,
} from "@4x-engine/core";

import { requireOwnedColony, settleColony } from "../colony/colony-settlement.js";
import { toQuestView, type QuestClaimView, type QuestView } from "./quest-view.js";

export class QuestService {
    constructor(
        private readonly pack: ContentPack,
        private readonly clock: Clock,
        private readonly unitOfWork: UnitOfWork
    ) {}

    /** Lists quests after settling and saving any deliveries. Throws `NOT_FOUND` for an unowned colony. */
    getQuests(accountId: string, colonyId: string): Promise<Array<QuestView>> {
        return this.unitOfWork.run(async (repositories) => {
            const { colony, now } = await this.settleOwnedColony(repositories, accountId, colonyId);
            await repositories.colonies.update(colony);

            return questStatuses(this.pack, colony, now).map(toQuestView);
        });
    }

    /** Claims a step atomically. Throws `NOT_FOUND` for an unowned colony and what claimQuestStep throws. */
    claimStep(
        accountId: string,
        colonyId: string,
        questId: string,
        step: number
    ): Promise<QuestClaimView> {
        return this.unitOfWork.run(async (repositories) => {
            const { colony, now } = await this.settleOwnedColony(repositories, accountId, colonyId);
            const credit = claimQuestStep(this.pack, colony, questId, step, now);
            await repositories.colonies.update(credit.colony);

            return {
                resources: credit.resources,
                items: credit.items,
                quest: toQuestView(credit.quest),
            };
        });
    }

    private async settleOwnedColony(
        repositories: Repositories,
        accountId: string,
        colonyId: string
    ) {
        const colony = requireOwnedColony(
            await repositories.colonies.findByIdForUpdate(colonyId),
            accountId
        );
        const now = this.clock.now();

        return { colony: await settleColony(this.pack, repositories, colony, now), now };
    }
}
