import type { FastifyBaseLogger } from "fastify";

export type LoopOptions = {
    /** What the loop does, as its log lines name it: "maintenance". */
    name: string;
    intervalMs: number;
    /**
     * Aborted when the server stops. A pass gets it, and starts no other unit of work once it is
     * aborted.
     */
    stopping: AbortSignal;
};

/** One round of a loop's work. It logs what it did itself; the loop logs only a failure. */
export type LoopPass = (stopping: AbortSignal) => Promise<void>;

/**
 * Runs `pass` every `intervalMs` until the returned function is called, which waits for a pass in
 * progress to end. Passes never overlap: one still running when the next is due takes its place.
 * A pass that fails is logged as one line, and the next one runs as usual; one that ends because
 * the server stops is logged as that. The timer is unref'd, so it never holds the process open.
 *
 * Every loop of a server shares one database connection: give its pass services built on the
 * server's background work (see oneAtATime).
 */
export function startLoop(
    log: FastifyBaseLogger,
    { name, intervalMs, stopping }: LoopOptions,
    pass: LoopPass
): () => Promise<void> {
    let running: Promise<void> | undefined;

    const runPass = async () => {
        try {
            await pass(stopping);
        } catch (error) {
            if (stopping.aborted && error === stopping.reason) {
                log.info({ loop: name }, `${name} stopped for shutdown`);
            } else {
                log.error({ err: error, loop: name }, `${name} failed`);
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
