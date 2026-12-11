import type { EventService, PruneService } from "@4x-engine/application";
import type { FastifyInstance } from "fastify";

/**
 * Finalises due event windows, then prunes arrival rows, every `intervalMs` while the app runs,
 * and stops when it closes. Housekeeping only: no result depends on it, so a missed or failed run
 * just leaves the work for the next one or the next leaderboard read. The timer is unref'd, so it never holds the process open.
 */
export function schedulePruning(
    app: FastifyInstance,
    pruneService: PruneService,
    eventService: EventService,
    intervalMs: number,
    marginMs: number
) {
    const timer = setInterval(() => {
        eventService
            .finalizeDueWindows()
            .then((finalizedWindows) => app.log.info({ finalizedWindows }, "finalised windows"))
            .catch((error: unknown) => app.log.error(error, "finalising windows failed"))
            .then(() => pruneService.pruneArrivals(marginMs))
            .then((counts) => app.log.info({ counts }, "pruned arrival rows"))
            .catch((error: unknown) => app.log.error(error, "pruning failed"));
    }, intervalMs);

    timer.unref();
    app.addHook("onClose", async () => clearInterval(timer));
}
