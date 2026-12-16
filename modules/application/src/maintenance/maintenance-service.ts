import type { EventService } from "../event/event-service.js";
import type { ReceiptRefundService } from "../receipt/receipt-refund-service.js";
import type { PruneService } from "./prune-service.js";

export class MaintenanceService {
    constructor(
        private readonly refunds: ReceiptRefundService,
        private readonly events: EventService,
        private readonly prune: PruneService
    ) {}

    /**
     * Reconciles before freezing rankings, then prunes rows the settles no longer need.
     *
     * Once `signal` is aborted, the step in progress finishes, no other starts, and the pass throws
     * the signal's reason. What it finished stays; the next pass does the rest.
     */
    async run(marginMs: number, signal?: AbortSignal) {
        const refundedReceipts = await this.refunds.reconcile(signal);
        const finalizedWindows = await this.events.finalizeDueWindows(marginMs, signal);
        return {
            ...(await this.prune.prune(marginMs, signal)),
            finalizedWindows,
            refundedReceipts,
        };
    }
}
