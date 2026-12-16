import {
    claimQuestStep,
    questStatuses,
    type Clock,
    type ContentPack,
    type Repositories,
    type UnitOfWork,
} from "@4x-engine/core";

import type { PlayerActions } from "../action/player-actions.js";
import { requireOwnedBase, settleBase } from "../base/base-settlement.js";
import { toQuestView, type QuestClaimView, type QuestView } from "./quest-view.js";

export class QuestService {
    constructor(
        private readonly pack: ContentPack,
        private readonly clock: Clock,
        private readonly unitOfWork: UnitOfWork,
        private readonly actions: PlayerActions
    ) {}

    /** Lists quests after settling and saving any deliveries. Throws `NOT_FOUND` for an unowned base. */
    getQuests(accountId: string, baseId: string): Promise<Array<QuestView>> {
        return this.unitOfWork.run(async (repositories) => {
            const { base, now } = await this.settleOwnedBase(repositories, accountId, baseId);
            await repositories.bases.update(base);

            return questStatuses(this.pack, base, now).map(toQuestView);
        });
    }

    /** Claims a step atomically. Throws `NOT_FOUND` for an unowned base and what claimQuestStep throws. */
    claimStep(
        accountId: string,
        baseId: string,
        questId: string,
        step: number
    ): Promise<QuestClaimView> {
        return this.actions.runForResult(accountId, baseId, async (repositories) => {
            const { base, now } = await this.settleOwnedBase(repositories, accountId, baseId);
            const credit = claimQuestStep(this.pack, base, questId, step, now);
            await repositories.bases.update(credit.base);

            return {
                resources: credit.resources,
                items: credit.items,
                quest: toQuestView(credit.quest),
            };
        });
    }

    private async settleOwnedBase(repositories: Repositories, accountId: string, baseId: string) {
        const base = requireOwnedBase(
            await repositories.bases.findByIdForUpdate(baseId),
            accountId
        );
        const now = this.clock.now();

        return { base: await settleBase(this.pack, repositories, base, now), now };
    }
}
