import type { RefundPollOptions } from "@4x-engine/application";
import type { FastifyBaseLogger } from "fastify";

/**
 * Logs when a store's refunds can't be read, and when they can again, instead of at every pass.
 * Until the store answers, each reason is logged once, also when it alternates with others. A
 * refund that a store took back too late is logged once as well. `findLog` gives none before the
 * server has its log.
 */
export function refundLog(
    findLog: () => FastifyBaseLogger | undefined
): Required<Pick<RefundPollOptions, "onPolled" | "onReversed">> {
    /** By poll that fails: the reasons it gave so far. */
    const failing = new Map<string, Set<string>>();
    /** The purchases that were told of as charged after all. */
    const reversed = new Set<string>();

    return {
        onPolled(name, error) {
            const reasons = failing.get(name);
            if (error === undefined) {
                if (reasons) {
                    failing.delete(name);
                    findLog()?.info({ provider: name }, "the store's refunds are read again");
                }
                return;
            }

            const reason = error instanceof Error ? error.message : JSON.stringify(error);
            if (reasons?.has(reason)) {
                return;
            }
            failing.set(name, new Set(reasons).add(reason));
            findLog()?.warn(
                { err: error, provider: name },
                "couldn't read a store's refunds; every pass asks again, and the rest goes on"
            );
        },
        onReversed({ provider, transactionId, accountId, baseId, productId }) {
            const purchase = `${provider} ${transactionId}`;
            if (reversed.has(purchase)) {
                return;
            }
            reversed.add(purchase);
            findLog()?.warn(
                { provider, transactionId, accountId, baseId, productId },
                "a store took back a refund whose goods are gone; the player has paid for them"
            );
        },
    };
}
