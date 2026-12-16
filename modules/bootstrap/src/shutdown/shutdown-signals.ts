import type { FastifyInstance } from "fastify";

const SIGNALS = ["SIGTERM", "SIGINT"] as const;

const CLEAN_EXIT_CODE = 0;

/** The shutdown failed, or had to be forced. */
const FAILED_EXIT_CODE = 1;

/**
 * Ends the process on SIGTERM or SIGINT. While the server boots there is nothing to finish, so it
 * exits at once; Postgres rolls back a migration that was running. Once `serve` has been called
 * with the listening app, it closes the app first and exits after `timeoutMs` at the latest.
 * Further signals change nothing.
 */
export function exitOnSignals(timeoutMs: number): { serve: (app: FastifyInstance) => void } {
    let running: FastifyInstance | undefined;
    let stopping = false;

    const stop = (signal: NodeJS.Signals) => {
        if (!running) {
            process.exit(CLEAN_EXIT_CODE);
        }
        if (stopping) {
            return;
        }

        stopping = true;
        running.log.info({ signal }, "shutting down");
        closeAndExit(running, timeoutMs);
    };
    for (const signal of SIGNALS) {
        process.on(signal, stop);
    }

    return { serve: (app) => (running = app) };
}

function closeAndExit(app: FastifyInstance, timeoutMs: number) {
    setTimeout(() => {
        app.log.error({ timeoutMs }, "shutdown took too long, exiting anyway");
        process.exit(FAILED_EXIT_CODE);
    }, timeoutMs);

    app.close().then(
        () => {
            app.log.info("shutdown complete");
            process.exit(CLEAN_EXIT_CODE);
        },
        (error: unknown) => {
            app.log.error(error, "shutdown failed");
            process.exit(FAILED_EXIT_CODE);
        }
    );
}
