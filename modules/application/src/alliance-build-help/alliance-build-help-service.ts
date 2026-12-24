import { randomUUID } from "node:crypto";

import {
    AllianceBuildHelpErrors,
    AllianceErrors,
    helpBuildUpgrade,
    requestBuildHelp,
    requireAllianceBuildHelp,
    type Clock,
    type ContentPack,
    type CurrentMembership,
    type Repositories,
    type UnitOfWork,
    type UpgradeTarget,
} from "@4x-engine/core";

import type { PlayerActions } from "../action/player-actions.js";
import { requireOwnedBase, settleBase } from "../base/base-settlement.js";
import { publishJobsScheduled } from "../base/job-scheduled.js";
import { toBuildHelpView } from "./alliance-build-help-view.js";

export class AllianceBuildHelpService {
    constructor(
        private readonly pack: ContentPack,
        private readonly clock: Clock,
        private readonly unitOfWork: UnitOfWork,
        private readonly actions: PlayerActions
    ) {}

    list(accountId: string, baseId: string) {
        return this.unitOfWork.run(async (repositories) => {
            const { member, ownedBaseId } = await this.lockMember(repositories, accountId, baseId);
            const requests = await repositories.allianceBuildHelp.listActive(
                member.allianceId,
                this.clock.now()
            );
            return {
                requests: requests.map((request) => toBuildHelpView(request, ownedBaseId)),
                maxHelpers: requireAllianceBuildHelp(this.pack).maxHelpers,
            };
        });
    }

    request(accountId: string, baseId: string, target: UpgradeTarget) {
        return this.actions.runForResult(accountId, baseId, async (repositories) => {
            const { member } = await this.lockMember(repositories, accountId, baseId);
            const base = requireOwnedBase(
                await repositories.bases.findByIdForUpdate(baseId),
                accountId
            );
            const now = this.clock.now();
            const settled = await settleBase(this.pack, repositories, base, now);
            const requested = requestBuildHelp(
                this.pack,
                settled,
                target,
                { requestId: randomUUID(), requesterMembershipId: member.id },
                now
            );

            await repositories.bases.update(requested.base);

            return toBuildHelpView(requested.request, base.id);
        });
    }

    async help(accountId: string, baseId: string, requestId: string): Promise<void> {
        await this.actions.runForResult(accountId, baseId, async (repositories) => {
            const { member, ownedBaseId } = await this.lockMember(repositories, accountId, baseId);
            const request = await repositories.allianceBuildHelp.findActive(
                member.allianceId,
                requestId,
                this.clock.now()
            );
            const base = request && (await repositories.bases.findByIdForUpdate(request.baseId));
            if (!base) {
                throw AllianceBuildHelpErrors.UNKNOWN_BUILD_HELP_REQUEST();
            }

            const now = this.clock.now();
            const settled = await settleBase(this.pack, repositories, base, now);
            const helped = helpBuildUpgrade(this.pack, settled, requestId, ownedBaseId, now);
            await repositories.bases.update(helped);
            publishJobsScheduled(repositories.domainEvents, settled, helped, now);

            return null;
        });
    }

    /**
     * Holds the base's membership stable through the operation; always locks the alliance before a
     * base. Throws `NOT_FOUND` for an unowned base and `NOT_IN_ALLIANCE` for a nonmember.
     */
    private async lockMember(
        repositories: Repositories,
        accountId: string,
        baseId: string
    ): Promise<{ member: CurrentMembership; ownedBaseId: string }> {
        const owned = requireOwnedBase(await repositories.bases.findById(baseId), accountId);
        requireAllianceBuildHelp(this.pack);
        const member = await repositories.alliances.lockCurrentMembership(owned.id);
        if (!member) {
            throw AllianceErrors.NOT_IN_ALLIANCE();
        }
        return { member, ownedBaseId: owned.id };
    }
}
