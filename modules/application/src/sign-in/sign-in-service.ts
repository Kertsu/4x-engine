import {
    claimSignIn,
    signInStatus,
    type Clock,
    type ContentPack,
    type SignInClaim,
    type SignInStatus,
    type UnitOfWork,
} from "@4x-engine/core";

import type { BaseCommandRunner } from "../base/base-commands.js";
import { requireOwnedBase } from "../base/base-settlement.js";

export class SignInService {
    constructor(
        private readonly pack: ContentPack,
        private readonly clock: Clock,
        private readonly unitOfWork: UnitOfWork,
        private readonly commands: BaseCommandRunner
    ) {}

    /** Reads without claiming. Throws `NOT_FOUND` for a missing or unowned base. */
    getStatus(accountId: string, baseId: string): Promise<SignInStatus> {
        return this.unitOfWork.run(async ({ bases }) => {
            const base = requireOwnedBase(await bases.findById(baseId), accountId);
            return signInStatus(this.pack, base.signIn, this.clock.now());
        });
    }

    /** Throws `NOT_FOUND` for a missing or unowned base, or the errors of `claimSignIn`. */
    claim(accountId: string, baseId: string): Promise<Omit<SignInClaim, "base">> {
        return this.commands.runReturning(accountId, baseId, async (settled, now) => {
            const { base, ...result } = claimSignIn(this.pack, settled, now);
            return { base, result };
        });
    }
}
