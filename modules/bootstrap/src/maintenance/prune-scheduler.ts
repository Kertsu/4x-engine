import type { MaintenanceService } from "@4x-engine/application";
import type { FastifyBaseLogger } from "fastify";

type PruneSchedule = {
    intervalMs: number;
    marginMs: number;
    /** Aborted when the server stops: the pass in progress then starts no other step. */
    stopping: AbortSignal;
};

/**
 * Runs the maintenance pass every `intervalMs` until the returned function is called, which waits
 * for a pass in progress to end. Passes never overlap, so together they hold at most one database
 * connection: a pass still running when the next is due takes its place.
 * The timer is unref'd, so it never holds the process open.
 */
export function schedulePruning(
    log: FastifyBaseLogger,
    maintenance: Pick<MaintenanceService, "run">,
    { intervalMs, marginMs, stopping }: PruneSchedule
): () => Promise<void> {
    let running: Promise<void> | undefined;

    const runPass = async () => {
        try {
            log.info({ counts: await maintenance.run(marginMs, stopping) }, "maintenance complete");
        } catch (error) {
            if (stopping.aborted && error === stopping.reason) {
                log.info("maintenance stopped for shutdown");
            } else {
                log.error(error, "maintenance failed");
            }
        }
    };
    const timer = setInterval(() => {
        running ??= runPass().finally(() => (running = undefined));
    }, intervalMs);
    timer.unref();

    return async () => {
        clearInterval(timer);
        await running;
    };
}
