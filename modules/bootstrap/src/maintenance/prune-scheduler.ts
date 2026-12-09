import type { PruneService } from "@4x-engine/application";
import type { FastifyInstance } from "fastify";

/**
 * Prunes arrival rows every `intervalMs` while the app runs, and stops when it closes.
 * Housekeeping only: no result depends on it, so a missed or failed run just leaves rows for the
 * next one. The timer is unref'd, so it never holds the process open.
 */
export function schedulePruning(
    app: FastifyInstance,
    pruneService: PruneService,
    intervalMs: number,
    marginMs: number
) {
    const timer = setInterval(() => {
        pruneService
            .pruneArrivals(marginMs)
            .then((counts) => app.log.info({ counts }, "pruned arrival rows"))
            .catch((error: unknown) => app.log.error(error, "pruning failed"));
    }, intervalMs);

    timer.unref();
    app.addHook("onClose", async () => clearInterval(timer));
}
