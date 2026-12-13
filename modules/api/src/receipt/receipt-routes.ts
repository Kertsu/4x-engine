import { z } from "zod";

import { ColonyParams, IdSchema } from "../shared/requests.js";
import type { RouteContext } from "../shared/route-context.js";

const GrantReceiptRequest = z.strictObject({ provider: IdSchema, receipt: z.json() });

export function registerReceiptRoutes({ app, services, callers }: RouteContext) {
    app.get("/colonies/:colonyId/products", async (request) => {
        const { colonyId } = ColonyParams.parse(request.params);
        return services.receipts.getProducts(await callers.accountIdOf(request), colonyId);
    });

    app.post("/colonies/:colonyId/receipts", async (request) => {
        const { colonyId } = ColonyParams.parse(request.params);
        const submission = GrantReceiptRequest.parse(request.body);

        return services.receipts.grant(await callers.accountIdOf(request), colonyId, submission);
    });
}
