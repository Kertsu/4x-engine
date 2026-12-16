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

const app = await createApp(config);

await app.listen({ host: LISTEN_HOST, port });
signals.serve(app);
