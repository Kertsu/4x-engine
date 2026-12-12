import type { EventService } from "../event/event-service.js";
import type { ReceiptRefundService } from "../receipt/receipt-refund-service.js";
import type { PruneService } from "./prune-service.js";

export class MaintenanceService {
    constructor(
        private readonly refunds: ReceiptRefundService,
        private readonly events: EventService,
        private readonly prune: PruneService
    ) {}

    /** Reconciles before freezing rankings, then prunes rows the settles no longer need. */
    async run(marginMs: number) {
        const refundedReceipts = await this.refunds.reconcile();
        const finalizedWindows = await this.events.finalizeDueWindows();
        return {
            ...(await this.prune.pruneArrivals(marginMs)),
            finalizedWindows,
            refundedReceipts,
        };
    }
}
