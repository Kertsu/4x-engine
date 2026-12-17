import { shownChances, shownDropCounts, type ContentPack, type UnitOfWork } from "@4x-engine/core";

import { requireOwnedBase } from "../base/base-settlement.js";
import { toDropCountView, type DropCountView, type DropView } from "./drop-view.js";

/** Responsible for showing players the chances of drop tables, and how far their guarantees are. */
export class DropService {
    constructor(
        private readonly pack: ContentPack,
        private readonly unitOfWork: UnitOfWork
    ) {}

    /**
     * The chances of a table, from the weights it is rolled with, and its guarantee beside them.
     * Throws `UNKNOWN_DROP` for a table the pack doesn't have, and `ODDS_HIDDEN` for one that hides
     * its chances.
     */
    getChances(dropId: string): DropView {
        const entries = shownChances(this.pack, dropId);
        const guarantee = this.pack.drops.find(({ id }) => id === dropId)?.guarantee;

        return {
            drop: dropId,
            entries,
            guarantee: guarantee ? { within: guarantee.within, entries: guarantee.entries } : null,
        };
    }

    /**
     * The base's counts towards the guarantees of the tables that show their chances, also those
     * at 0. A read: it saves nothing. Throws `NOT_FOUND` for a base the account doesn't own.
     */
    getCounts(accountId: string, baseId: string): Promise<Array<DropCountView>> {
        return this.unitOfWork.run(async ({ bases }) => {
            const base = requireOwnedBase(await bases.findById(baseId), accountId);
            return shownDropCounts(this.pack, base.dropCounts).map(toDropCountView);
        });
    }
}
