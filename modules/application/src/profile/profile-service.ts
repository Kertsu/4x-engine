import { randomUUID } from "node:crypto";

import {
    CommonErrors,
    defaultBaseName,
    profileIdentity,
    profileUnlocks,
    resetBaseProfile,
    updateBaseProfile,
    type Clock,
    type Base,
    type BaseRepository,
    type ContentPack,
    type ProfileChanges,
    type ProfileUnlocks,
    type RandomSource,
    type UnitOfWork,
} from "@4x-engine/core";

import type { BaseCommandRunner } from "../base/base-commands.js";
import { requireOwnedBase, settleBase } from "../base/base-settlement.js";
import { withAvailableProfileName } from "./profile-name-retry.js";
import { toProfileView, type ProfileView } from "./profile-view.js";

export class ProfileService {
    constructor(
        private readonly pack: ContentPack,
        private readonly clock: Clock,
        private readonly random: RandomSource,
        private readonly unitOfWork: UnitOfWork,
        private readonly commands: BaseCommandRunner
    ) {}

    /** Public to signed-in players. Throws `NOT_FOUND` for an unknown base. */
    getProfile(baseId: string): Promise<ProfileView> {
        return this.unitOfWork.run(async ({ bases, alliances }) => {
            const found = await bases.findProfile(baseId);
            if (!found) {
                throw CommonErrors.NOT_FOUND("base not found");
            }

            return toProfileView(this.pack, found, await alliances.currentTag(found.id));
        });
    }

    /** Throws `NOT_FOUND` for a missing or unowned base. */
    getUnlocks(accountId: string, baseId: string): Promise<ProfileUnlocks> {
        return this.unitOfWork.run(async ({ bases }) => {
            const { profile } = requireOwnedBase(await bases.findProfile(baseId), accountId);
            return profileUnlocks(this.pack, profile);
        });
    }

    /** Throws `NOT_FOUND` for a missing or unowned base, `NAME_TAKEN`, or a core profile error. */
    updateProfile(
        accountId: string,
        baseId: string,
        changes: ProfileChanges
    ): Promise<ProfileView> {
        return this.commands.runReturning(
            accountId,
            baseId,
            async (settled, now, { bases, alliances }) => {
                const base = updateBaseProfile(this.pack, settled, changes, now);
                await this.recordReplacement(bases, settled, base, now);
                const allianceTag = await alliances.currentTag(base.id);
                return { base, result: toProfileView(this.pack, base, allianceTag) };
            }
        );
    }

    /**
     * Operator-only; no HTTP route. Throws `NOT_FOUND` for an unknown base, or `CONFLICT` when
     * no fallback name a rename accepts is left.
     */
    resetProfile(baseId: string): Promise<ProfileView> {
        const reportId = randomUUID();
        return withAvailableProfileName(this.pack.profile, baseId, this.random, (pick) =>
            this.unitOfWork.run(async (repositories) => {
                const found = await repositories.bases.findByIdForUpdate(baseId);
                if (!found) {
                    throw CommonErrors.NOT_FOUND("base not found");
                }
                const now = this.clock.now();
                const settled = await settleBase(this.pack, repositories, found, now);
                const name = await pick(defaultBaseName(this.pack.profile, found.id), {
                    homeWorldId: found.homeWorldId,
                    bases: repositories.bases,
                });
                const base = resetBaseProfile(settled, now, { reportId, name });

                await this.recordReplacement(repositories.bases, settled, base, now);
                await repositories.bases.update(base);
                return toProfileView(
                    this.pack,
                    base,
                    await repositories.alliances.currentTag(base.id)
                );
            })
        );
    }

    private async recordReplacement(
        bases: BaseRepository,
        previous: Base,
        changed: Base,
        now: Date
    ): Promise<void> {
        const before = profileIdentity(this.pack, previous.profile);
        const after = profileIdentity(this.pack, changed.profile);
        if (before.name !== after.name || before.avatar !== after.avatar) {
            await bases.recordProfileReplacement(changed.id, now, before);
        }
    }
}
