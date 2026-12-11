import {
    assignGroup,
    CommonErrors,
    type Clock,
    type ContentPack,
    type UnitOfWork,
} from "@4x-engine/core";

import { settleColony } from "../colony/colony-settlement.js";

/** A colony's group now, as an operator sees it. */
export type ColonyGroupView = { colonyId: string; groupId: string | null };

/** Groups, for operators: which colony is in which group. */
export class GroupService {
    constructor(
        private readonly pack: ContentPack,
        private readonly clock: Clock,
        private readonly unitOfWork: UnitOfWork
    ) {}

    /**
     * Puts the colony in `groupId` (null: in none) from now on, settling it first so what landed
     * before counts for its old group. Throws `NOT_FOUND` for an unknown colony.
     */
    assignGroup(colonyId: string, groupId: string | null): Promise<ColonyGroupView> {
        return this.unitOfWork.run(async (repositories) => {
            const colony = await repositories.colonies.findByIdForUpdate(colonyId);
            if (!colony) {
                throw CommonErrors.NOT_FOUND("colony not found");
            }
            const now = this.clock.now();

            const settled = await settleColony(this.pack, repositories, colony, now);
            await repositories.colonies.update(assignGroup(settled, groupId, now));

            return { colonyId, groupId };
        });
    }
}
