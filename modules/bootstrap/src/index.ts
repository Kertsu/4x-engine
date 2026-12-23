import { createApp } from "./app.js";
import {
    appConfigFromEnvironment,
    LISTEN_HOST,
    portFromEnvironment,
    shutdownTimeoutFromEnvironment,
} from "./config/environment.js";
import { serverLogger } from "./log/server-logger.js";
import { exitOnSignals } from "./shutdown/shutdown-signals.js";

/** The boot failed. */
const FAILED_EXIT_CODE = 1;

const logger = serverLogger();
const config = { ...appConfigFromEnvironment(), logger };
const port = portFromEnvironment();
const signals = exitOnSignals(shutdownTimeoutFromEnvironment());

try {
    // Listening first: a server that can't take the place of the others doesn't make its pack
    // active.
    const app = await createApp({
        ...config,
        listen: (server) => server.listen({ host: LISTEN_HOST, port }),
    });
    signals.serve(app);
} catch (error) {
    // Through the logger, which leaves out the values of a query that failed.
    logger.fatal(error, "the server failed to start");
    process.exit(FAILED_EXIT_CODE);
}
