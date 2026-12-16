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

import { requireOwnedBase, settleBase } from "../base/base-settlement.js";
import { toBuildHelpView } from "./alliance-build-help-view.js";

export class AllianceBuildHelpService {
    constructor(
        private readonly pack: ContentPack,
        private readonly clock: Clock,
        private readonly unitOfWork: UnitOfWork
    ) {}

    list(accountId: string, baseId: string) {
        return this.runForMember(accountId, baseId, async (repositories, member, ownedBaseId) => {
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
        return this.runForMember(accountId, baseId, async (repositories, member) => {
            const base = requireOwnedBase(
                await repositories.bases.findByIdForUpdate(baseId),
                accountId
            );
            const now = this.clock.now();
            const settled = await settleBase(this.pack, repositories, base, now);
            const requested = requestBuildHelp(
                settled,
                target,
                { requestId: randomUUID(), requesterMembershipId: member.id },
                now
            );

            await repositories.bases.update(requested.base);

            return toBuildHelpView(requested.request, base.id);
        });
    }

    help(accountId: string, baseId: string, requestId: string): Promise<void> {
        return this.runForMember(accountId, baseId, async (repositories, member, ownedBaseId) => {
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
            await repositories.bases.update(
                helpBuildUpgrade(this.pack, settled, requestId, ownedBaseId, now)
            );
        });
    }

    /** Holds membership stable through the operation; always locks the alliance before a base. */
    private runForMember<Result>(
        accountId: string,
        baseId: string,
        work: (
            repositories: Repositories,
            member: CurrentMembership,
            ownedBaseId: string
        ) => Promise<Result>
    ): Promise<Result> {
        return this.unitOfWork.run(async (repositories) => {
            const owned = requireOwnedBase(await repositories.bases.findById(baseId), accountId);
            requireAllianceBuildHelp(this.pack);
            const member = await repositories.alliances.lockCurrentMembership(owned.id);
            if (!member) {
                throw AllianceErrors.NOT_IN_ALLIANCE();
            }
            return work(repositories, member, owned.id);
        });
    }
}
