import type { MaintenanceService } from "@4x-engine/application";
import type { FastifyInstance } from "fastify";

/**
 * Runs the maintenance pass every `intervalMs` while the app runs and stops when it closes.
 * The timer is unref'd, so it never holds the process open.
 */
export function schedulePruning(
    app: FastifyInstance,
    maintenance: MaintenanceService,
    intervalMs: number,
    marginMs: number
) {
    const timer = setInterval(() => {
        maintenance
            .run(marginMs)
            .then((counts) => app.log.info({ counts }, "maintenance complete"))
            .catch((error: unknown) => app.log.error(error, "maintenance failed"));
    }, intervalMs);

    timer.unref();
    app.addHook("onClose", async () => clearInterval(timer));
}
