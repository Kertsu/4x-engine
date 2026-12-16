import { createApp } from "./app.js";
import {
    appConfigFromEnvironment,
    LISTEN_HOST,
    portFromEnvironment,
} from "./config/environment.js";

const config = appConfigFromEnvironment();
const port = portFromEnvironment();

const app = await createApp(config);

await app.listen({ host: LISTEN_HOST, port });
