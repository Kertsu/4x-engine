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

import { requireOwnedColony, settleColony } from "../colony/colony-settlement.js";
import { toBuildHelpView } from "./alliance-build-help-view.js";

export class AllianceBuildHelpService {
    constructor(
        private readonly pack: ContentPack,
        private readonly clock: Clock,
        private readonly unitOfWork: UnitOfWork
    ) {}

    list(accountId: string, colonyId: string) {
        return this.runForMember(
            accountId,
            colonyId,
            async (repositories, member, ownedColonyId) => {
                const requests = await repositories.allianceBuildHelp.listActive(
                    member.allianceId,
                    this.clock.now()
                );
                return {
                    requests: requests.map((request) => toBuildHelpView(request, ownedColonyId)),
                    maxHelpers: requireAllianceBuildHelp(this.pack).maxHelpers,
                };
            }
        );
    }

    request(accountId: string, colonyId: string, target: UpgradeTarget) {
        return this.runForMember(accountId, colonyId, async (repositories, member) => {
            const colony = requireOwnedColony(
                await repositories.colonies.findByIdForUpdate(colonyId),
                accountId
            );
            const now = this.clock.now();
            const settled = await settleColony(this.pack, repositories, colony, now);
            const requested = requestBuildHelp(
                settled,
                target,
                { requestId: randomUUID(), requesterMembershipId: member.id },
                now
            );

            await repositories.colonies.update(requested.colony);

            return toBuildHelpView(requested.request, colony.id);
        });
    }

    help(accountId: string, colonyId: string, requestId: string): Promise<void> {
        return this.runForMember(
            accountId,
            colonyId,
            async (repositories, member, ownedColonyId) => {
                const request = await repositories.allianceBuildHelp.findActive(
                    member.allianceId,
                    requestId,
                    this.clock.now()
                );
                const colony =
                    request && (await repositories.colonies.findByIdForUpdate(request.colonyId));
                if (!colony) {
                    throw AllianceBuildHelpErrors.UNKNOWN_BUILD_HELP_REQUEST();
                }

                const now = this.clock.now();
                const settled = await settleColony(this.pack, repositories, colony, now);
                await repositories.colonies.update(
                    helpBuildUpgrade(this.pack, settled, requestId, ownedColonyId, now)
                );
            }
        );
    }

    /** Holds membership stable through the operation; always locks the alliance before a colony. */
    private runForMember<Result>(
        accountId: string,
        colonyId: string,
        work: (
            repositories: Repositories,
            member: CurrentMembership,
            ownedColonyId: string
        ) => Promise<Result>
    ): Promise<Result> {
        return this.unitOfWork.run(async (repositories) => {
            const owned = requireOwnedColony(
                await repositories.colonies.findById(colonyId),
                accountId
            );
            requireAllianceBuildHelp(this.pack);
            const member = await repositories.alliances.lockCurrentMembership(owned.id);
            if (!member) {
                throw AllianceErrors.NOT_IN_ALLIANCE();
            }
            return work(repositories, member, owned.id);
        });
    }
}
