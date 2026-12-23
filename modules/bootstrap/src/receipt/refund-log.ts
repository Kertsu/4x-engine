import type { RefundPollOptions } from "@4x-engine/application";
import type { FastifyBaseLogger } from "fastify";

/**
 * Logs when a store's refunds can't be read, and when they can again, instead of at every pass.
 * Until the store answers, each reason is logged once, also when it alternates with others.
 * `findLog` gives none before the server has its log.
 */
export function refundLog(
    findLog: () => FastifyBaseLogger | undefined
): NonNullable<RefundPollOptions["onPolled"]> {
    /** By store that fails: the reasons it gave so far. */
    const failing = new Map<string, Set<string>>();

    return (provider, error) => {
        const reasons = failing.get(provider);
        if (error === undefined) {
            if (reasons) {
                failing.delete(provider);
                findLog()?.info({ provider }, "the store's refunds are read again");
            }
            return;
        }

        const reason = error instanceof Error ? error.message : JSON.stringify(error);
        if (reasons?.has(reason)) {
            return;
        }
        failing.set(provider, new Set(reasons).add(reason));
        findLog()?.warn(
            { err: error, provider },
            "couldn't read a store's refunds; every pass asks again, and the rest goes on"
        );
    };
}
