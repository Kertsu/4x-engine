import type { MaintenanceService } from "@4x-engine/application";
import type { FastifyInstance } from "fastify";

/**
 * Runs the maintenance pass every `intervalMs` while the app runs and stops when it closes. Passes
 * never overlap, so together they hold at most one database connection: a pass still running when
 * the next is due takes its place.
 * The timer is unref'd, so it never holds the process open.
 */
export function schedulePruning(
    app: FastifyInstance,
    maintenance: Pick<MaintenanceService, "run">,
    intervalMs: number,
    marginMs: number
) {
    let running = false;
    const timer = setInterval(() => {
        if (running) {
            return;
        }

        running = true;
        maintenance
            .run(marginMs)
            .then((counts) => app.log.info({ counts }, "maintenance complete"))
            .catch((error: unknown) => app.log.error(error, "maintenance failed"))
            .finally(() => (running = false));
    }, intervalMs);

    timer.unref();
    app.addHook("onClose", async () => clearInterval(timer));
}
