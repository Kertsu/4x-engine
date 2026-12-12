import type { Clock, Colony, ContentPack, Repositories, UnitOfWork, Work } from "@4x-engine/core";

import { requireOwnedColony, settleColony } from "./colony-settlement.js";
import { toColonyView, type ColonyView } from "./colony-view.js";

/**
 * A change to a settled colony at `now`. It may write other rows through `repositories` (an
 * arrival, an attack); the runner saves the colony it returns.
 */
export type ColonyCommand = (
    settled: Colony,
    now: Date,
    repositories: Repositories
) => Colony | Promise<Colony>;

/**
 * Runs player commands on a colony: each one locks the colony, settles it, applies the change
 * and saves it in one unit of work.
 */
export class ColonyCommandRunner {
    constructor(
        private readonly pack: ContentPack,
        private readonly clock: Clock,
        private readonly unitOfWork: UnitOfWork
    ) {}

    /**
     * Runs `command` on the account's colony and returns the saved colony's view.
     *
     * The row lock serialises concurrent commands on one colony, so a second build request sees
     * the first one's queue and gets QUEUE_BUSY. `now` is read after the lock so time never runs
     * backwards relative to the write we waited for.
     *
     * Throws `NOT_FOUND` for a colony the account doesn't own, and whatever `command` throws.
     */
    run(
        accountId: string,
        colonyId: string,
        command: ColonyCommand,
        consistency: "shared" | "exclusive" = "shared"
    ): Promise<ColonyView> {
        const work: Work<ColonyView> = async (repositories) => {
            const colony = requireOwnedColony(
                await repositories.colonies.findByIdForUpdate(colonyId),
                accountId
            );
            const now = this.clock.now();

            const settled = await settleColony(this.pack, repositories, colony, now);
            const changed = await command(settled, now, repositories);

            await repositories.colonies.update(changed);

            return toColonyView(this.pack, changed);
        };
        return consistency === "exclusive"
            ? this.unitOfWork.runAlone(work)
            : this.unitOfWork.run(work);
    }
}
