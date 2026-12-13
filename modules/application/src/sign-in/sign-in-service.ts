import {
    claimSignIn,
    signInStatus,
    type Clock,
    type ContentPack,
    type SignInClaim,
    type SignInStatus,
    type UnitOfWork,
} from "@4x-engine/core";

import type { ColonyCommandRunner } from "../colony/colony-commands.js";
import { requireOwnedColony } from "../colony/colony-settlement.js";

export class SignInService {
    constructor(
        private readonly pack: ContentPack,
        private readonly clock: Clock,
        private readonly unitOfWork: UnitOfWork,
        private readonly commands: ColonyCommandRunner
    ) {}

    /** Reads without claiming. Throws `NOT_FOUND` for a missing or unowned colony. */
    getStatus(accountId: string, colonyId: string): Promise<SignInStatus> {
        return this.unitOfWork.run(async ({ colonies }) => {
            const colony = requireOwnedColony(await colonies.findById(colonyId), accountId);
            return signInStatus(this.pack, colony.signIn, this.clock.now());
        });
    }

    /** Throws `NOT_FOUND` for a missing or unowned colony, or the errors of `claimSignIn`. */
    claim(accountId: string, colonyId: string): Promise<Omit<SignInClaim, "colony">> {
        return this.commands.runReturning(accountId, colonyId, async (settled, now) => {
            const { colony, ...result } = claimSignIn(this.pack, settled, now);
            return { colony, result };
        });
    }
}
