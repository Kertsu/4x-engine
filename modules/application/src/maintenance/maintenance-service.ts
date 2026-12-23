import type { AccountDeletionService } from "../account/account-deletion-service.js";
import type { EventFreezeService } from "../event/event-freeze-service.js";
import type { ReceiptRefundService } from "../receipt/receipt-refund-service.js";
import type { PruneService } from "./prune-service.js";

export class MaintenanceService {
    constructor(
        private readonly refunds: ReceiptRefundService,
        private readonly freezer: EventFreezeService,
        private readonly prune: PruneService,
        private readonly deletions: AccountDeletionService
    ) {}

    /**
     * Reconciles refunds, freezes the event rankings that are due as the freeze loop does,
     * carries out the account deletions that are due, then prunes rows the settles no longer
     * need. A base with an arrival that can't be processed now is left out of each step, for the
     * next pass, and named in `pendingBases`; the steps go on for the others.
     *
     * Once `signal` is aborted, the step in progress finishes, no other starts, and the pass throws
     * the signal's reason. What it finished stays; the next pass does the rest.
     */
    async run(marginMs: number, signal?: AbortSignal) {
        const { refunded: refundedReceipts, pending } = await this.refunds.reconcile(signal);
        // With refunds left for later, the freeze reconciles them itself and waits for them.
        const { frozenWindows, waitingWindows } = await this.freezer.freezeDue({
            signal,
            reconciled: pending.length === 0,
            sweep: true,
        });
        const deleted = await this.deletions.deleteDue(signal);
        const pruned = await this.prune.prune(marginMs, signal);
        return {
            ...pruned,
            ...deleted,
            frozenWindows,
            waitingWindows,
            refundedReceipts,
            pendingBases: [
                ...new Set([
                    ...pruned.pendingBases,
                    ...pending.map(({ baseId }) => baseId),
                    ...deleted.pendingBases,
                ]),
            ],
        };
    }
}
