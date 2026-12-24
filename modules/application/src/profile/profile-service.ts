import { randomUUID } from "node:crypto";

import {
    CommonErrors,
    isShielded,
    profileUnlocks,
    shieldSourcesOf,
    updateBaseProfile,
    withPower,
    type Clock,
    type ContentPack,
    type ProfileChanges,
    type ProfileUnlocks,
    type RandomSource,
    type ShieldSources,
    type UnitOfWork,
} from "@4x-engine/core";

import type { BaseCommandRunner } from "../base/base-commands.js";
import { requireOwnedBase, settleBase } from "../base/base-settlement.js";
import { withAvailableProfileName } from "./profile-name-retry.js";
import { recordProfileReplacement, resetToFallbackName } from "./profile-reset.js";
import { toProfileView, type ProfileView, type PublicProfileView } from "./profile-view.js";

export class ProfileService {
    private readonly shields: ShieldSources;

    constructor(
        private readonly pack: ContentPack,
        private readonly clock: Clock,
        private readonly random: RandomSource,
        private readonly unitOfWork: UnitOfWork,
        private readonly commands: BaseCommandRunner
    ) {
        this.shields = shieldSourcesOf(pack);
    }

    /** Public to signed-in players. Throws `NOT_FOUND` for an unknown base. */
    getProfile(baseId: string): Promise<PublicProfileView> {
        return this.unitOfWork.run(async ({ bases, alliances }) => {
            const found = await bases.findPublicProfile(baseId, this.shields.parts);
            if (!found) {
                throw CommonErrors.NOT_FOUND("base not found");
            }

            return {
                ...toProfileView(this.pack, found, await alliances.currentTag(found.id)),
                shielded: isShielded(this.shields.pack, found.shieldState, this.clock.now()),
            };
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
                await recordProfileReplacement(this.pack, bases, settled, base, now);
                const allianceTag = await alliances.currentTag(base.id);
                // With the power that saving it stores.
                const saved = withPower(this.pack, base);
                return { base, result: toProfileView(this.pack, saved, allianceTag) };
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
                const base = await resetToFallbackName(
                    this.pack,
                    repositories.bases,
                    settled,
                    now,
                    { reportId, pick }
                );

                await repositories.bases.update(base);
                return toProfileView(
                    this.pack,
                    withPower(this.pack, base),
                    await repositories.alliances.currentTag(base.id)
                );
            })
        );
    }
}
