import { z } from "zod";

import { BaseParams, UuidOrTextSchema } from "../shared/requests.js";
import type { RouteContext } from "../shared/route-context.js";

/** Most report ids one request may mark read. */
const MAX_READ_IDS = 100;

const MarkReadRequest = z.union([
    z.object({ ids: z.array(UuidOrTextSchema).max(MAX_READ_IDS) }),
    z.object({ all: z.literal(true) }),
]);

export function registerReportRoutes({ app, services, callers }: RouteContext) {
    app.get("/bases/:baseId/reports", async (request) => {
        const { baseId } = BaseParams.parse(request.params);

        return services.reports.getReports(await callers.accountIdOf(request), baseId);
    });

    app.post("/bases/:baseId/reports/read", async (request) => {
        const { baseId } = BaseParams.parse(request.params);
        const body = MarkReadRequest.parse(request.body);
        const ids = "all" in body ? "all" : body.ids;

        return services.reports.markReportsRead(await callers.accountIdOf(request), baseId, ids);
    });
}
