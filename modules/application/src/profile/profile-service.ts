import { randomUUID } from "node:crypto";

import {
    CommonErrors,
    profileUnlocks,
    resetColonyProfile,
    updateColonyProfile,
    type Clock,
    type ContentPack,
    type ProfileChanges,
    type ProfileUnlocks,
    type UnitOfWork,
} from "@4x-engine/core";

import type { ColonyCommandRunner } from "../colony/colony-commands.js";
import { requireOwnedColony, settleColony } from "../colony/colony-settlement.js";
import { withAvailableProfileName } from "./profile-name-retry.js";
import { toProfileView, type ProfileView } from "./profile-view.js";

export class ProfileService {
    constructor(
        private readonly pack: ContentPack,
        private readonly clock: Clock,
        private readonly unitOfWork: UnitOfWork,
        private readonly commands: ColonyCommandRunner
    ) {}

    /** Public to signed-in players. Throws `NOT_FOUND` for an unknown colony. */
    getProfile(colonyId: string): Promise<ProfileView> {
        return this.unitOfWork.run(async ({ colonies }) => {
            const found = await colonies.findProfile(colonyId);
            if (!found) {
                throw CommonErrors.NOT_FOUND("colony not found");
            }

            return toProfileView(this.pack, found);
        });
    }

    /** Throws `NOT_FOUND` for a missing or unowned colony. */
    getUnlocks(accountId: string, colonyId: string): Promise<ProfileUnlocks> {
        return this.unitOfWork.run(async ({ colonies }) => {
            const { profile } = requireOwnedColony(await colonies.findProfile(colonyId), accountId);
            return profileUnlocks(this.pack, profile);
        });
    }

    /** Throws `NOT_FOUND` for a missing or unowned colony, `NAME_TAKEN`, or a core profile error. */
    updateProfile(
        accountId: string,
        colonyId: string,
        changes: ProfileChanges
    ): Promise<ProfileView> {
        return this.commands.runReturning(accountId, colonyId, async (settled, now) => {
            const colony = updateColonyProfile(this.pack, settled, changes, now);
            return { colony, result: toProfileView(this.pack, colony) };
        });
    }

    /** Operator-only; no HTTP route. Throws `NOT_FOUND` for an unknown colony. */
    resetProfile(colonyId: string): Promise<ProfileView> {
        const reportId = randomUUID();
        return withAvailableProfileName((attempt) =>
            this.unitOfWork.run(async (repositories) => {
                const found = await repositories.colonies.findByIdForUpdate(colonyId);
                if (!found) {
                    throw CommonErrors.NOT_FOUND("colony not found");
                }
                const now = this.clock.now();
                const settled = await settleColony(this.pack, repositories, found, now);
                const colony = resetColonyProfile(settled, now, { reportId, attempt });

                await repositories.colonies.update(colony);
                return toProfileView(this.pack, colony);
            })
        );
    }
}
