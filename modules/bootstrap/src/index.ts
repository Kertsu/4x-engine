import { createApp } from "./app.js";
import {
    appConfigFromEnvironment,
    LISTEN_HOST,
    portFromEnvironment,
} from "./config/environment.js";

const app = await createApp(appConfigFromEnvironment());

await app.listen({ host: LISTEN_HOST, port: portFromEnvironment() });
