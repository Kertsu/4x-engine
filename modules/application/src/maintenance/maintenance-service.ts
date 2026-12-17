import type { EventFreezeService } from "../event/event-freeze-service.js";
import type { ReceiptRefundService } from "../receipt/receipt-refund-service.js";
import type { PruneService } from "./prune-service.js";

export class MaintenanceService {
    constructor(
        private readonly refunds: ReceiptRefundService,
        private readonly freezer: EventFreezeService,
        private readonly prune: PruneService
    ) {}

    /**
     * Reconciles refunds, freezes the event rankings that are due as the freeze loop does, then
     * prunes rows the settles no longer need.
     *
     * Once `signal` is aborted, the step in progress finishes, no other starts, and the pass throws
     * the signal's reason. What it finished stays; the next pass does the rest.
     */
    async run(marginMs: number, signal?: AbortSignal) {
        const refundedReceipts = await this.refunds.reconcile(signal);
        const { frozenWindows, waitingWindows } = await this.freezer.freezeDue({
            signal,
            reconciled: true,
            sweep: true,
        });
        return {
            ...(await this.prune.prune(marginMs, signal)),
            frozenWindows,
            waitingWindows,
            refundedReceipts,
        };
    }
}
