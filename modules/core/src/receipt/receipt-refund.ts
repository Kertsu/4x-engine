import { isReversal, toldAt, type StoreNotice } from "./receipt-provider.js";
import type { Receipt } from "./receipt.js";

/** What a purchase's ledger row says of its refunds. */
export type RefundRecord = Pick<Receipt, "status" | "voidedAt" | "refundToldAt" | "reversedAt">;

/**
 * What a notice of the store changes for a granted purchase: `takeBack` its goods, `giveBack` what
 * a void took, or `note` only when the store told of it, so that nothing it told before counts any
 * more. Null when the row has it, or something the store told later.
 *
 * The row alone decides, so it doesn't matter how often, in which order or to which server the
 * store lists a notice.
 */
export function noticeEffect(
    record: RefundRecord,
    notice: StoreNotice
): "takeBack" | "giveBack" | "note" | null {
    const { status, reversedAt } = record;
    const told = toldAt(notice);
    if (isReversal(notice)) {
        if (status === "voided") {
            const refundedAt = lastRefundToldAt(record);
            return !refundedAt || told >= refundedAt ? "giveBack" : null;
        }
        return !reversedAt || told > reversedAt ? "note" : null;
    }

    if (reversedAt && told <= reversedAt) {
        return null;
    }
    if (status === "granted") {
        return "takeBack";
    }
    const refundedAt = lastRefundToldAt(record);
    return !refundedAt || told > refundedAt ? "note" : null;
}

/**
 * When the store told of the refund that voided the row. A server of the version before saves only
 * `voidedAt`, also over a row whose goods came back: `refundToldAt` is of an earlier refund then.
 */
function lastRefundToldAt({ voidedAt, refundToldAt, reversedAt }: RefundRecord): Date | null {
    return refundToldAt && (!reversedAt || refundToldAt > reversedAt) ? refundToldAt : voidedAt;
}
