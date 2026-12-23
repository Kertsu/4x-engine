import type { FreezePass } from "@4x-engine/application";
import type { FastifyBaseLogger } from "fastify";

/**
 * Logs what passes of the freeze did, each problem once: a base that fails to settle when it first
 * fails (on any server, see EventFreezeService), a window frozen without some bases when it is
 * frozen, a window whose freeze fails, or refunds that can't be reconciled, when the reason is
 * new on this server, a refund that a window waits for when this server first meets it, and a
 * window that waits for its template when a sweep first finds it. A pass that froze nothing and
 * met nothing new logs nothing.
 */
export function freezeLog(log: FastifyBaseLogger): (pass: FreezePass) => void {
    /** What failed or waited in the last pass, by window id (and base, or "receipts"), with why. */
    let failing = new Map<string, string>();
    /** Windows that waited for their template at the last sweep. */
    let missing = new Set<string>();

    return (pass) => {
        if (pass.frozenWindows > 0) {
            log.info({ frozenWindows: pass.frozenWindows }, "event rankings frozen");
        }
        for (const { windowId, baseId, error } of pass.newFailures) {
            log.warn(
                { err: error, windowId, baseId },
                "a base failed to settle before an event ranking froze; it is tried again"
            );
        }
        for (const { windowId, baseIds } of pass.skippedBases) {
            log.error(
                { windowId, baseIds },
                "froze an event ranking with the points of bases that kept failing to settle"
            );
        }

        const failingNow = new Map<string, string>();
        for (const { windowId, error } of pass.failedWindows) {
            const reason = reasonOf(error);
            failingNow.set(windowId, reason);
            if (failing.get(windowId) !== reason) {
                log.error({ err: error, windowId }, "an event ranking failed to freeze");
            }
        }
        for (const { windowId, baseId, error } of pass.refundWaits) {
            const refund = `${windowId} ${baseId}`;
            const reason = reasonOf(error);
            failingNow.set(refund, reason);
            if (failing.get(refund) !== reason) {
                log.warn(
                    { err: error, windowId, baseId },
                    "an event ranking waits for a refund that waits for an arrival of its base, for as long as that takes; the error names the arrival"
                );
            }
        }
        if (pass.reconcileError !== undefined) {
            const reason = reasonOf(pass.reconcileError);
            failingNow.set("receipts", reason);
            if (failing.get("receipts") !== reason) {
                log.error(
                    { err: pass.reconcileError },
                    "refunds failed to reconcile; rankings that score receipts wait"
                );
            }
        }
        failing = failingNow;

        if (pass.swept) {
            for (const { windowId, templateId } of pass.missingTemplates) {
                if (!missing.has(windowId)) {
                    log.warn(
                        { windowId, templateId },
                        "an event ranking waits for its template to be back in the pack"
                    );
                }
            }
            missing = new Set(pass.missingTemplates.map(({ windowId }) => windowId));
        }
    };
}

/** What tells one failure from another: an error's message, or the value thrown. */
function reasonOf(error: unknown): string {
    return error instanceof Error ? error.message : JSON.stringify(error);
}
