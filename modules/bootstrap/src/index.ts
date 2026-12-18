import { createApp } from "./app.js";
import {
    appConfigFromEnvironment,
    LISTEN_HOST,
    portFromEnvironment,
    shutdownTimeoutFromEnvironment,
} from "./config/environment.js";
import { exitOnSignals } from "./shutdown/shutdown-signals.js";

const config = appConfigFromEnvironment();
const port = portFromEnvironment();
const signals = exitOnSignals(shutdownTimeoutFromEnvironment());

// Listening first: a server that can't take the place of the others doesn't make its pack active.
const app = await createApp({
    ...config,
    listen: (server) => server.listen({ host: LISTEN_HOST, port }),
});
signals.serve(app);
