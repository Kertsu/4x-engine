import type { Services } from "@4x-engine/application";
import type { FastifyInstance } from "fastify";

import type { CallerResolver } from "../security/caller-resolver.js";

/** What every group of routes is registered with. */
export type RouteContext = {
    app: FastifyInstance;
    services: Services;
    callers: CallerResolver;
};
