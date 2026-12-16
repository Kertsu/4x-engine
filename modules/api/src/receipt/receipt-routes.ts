import { z } from "zod";

import { BaseParams, IdSchema } from "../shared/requests.js";
import type { RouteContext } from "../shared/route-context.js";

const ProductParams = BaseParams.extend({ productId: IdSchema });
const GrantReceiptRequest = z.strictObject({ provider: IdSchema, receipt: z.json() });

export function registerReceiptRoutes({ app, services, callers }: RouteContext) {
    app.get("/bases/:baseId/products", async (request) => {
        const { baseId } = BaseParams.parse(request.params);
        return services.receipts.getProducts(await callers.accountIdOf(request), baseId);
    });

    app.post("/bases/:baseId/products/:productId/reserve", async (request) => {
        const { baseId, productId } = ProductParams.parse(request.params);

        return services.receipts.reserve(await callers.accountIdOf(request), baseId, productId);
    });

    app.post("/bases/:baseId/receipts", async (request) => {
        const { baseId } = BaseParams.parse(request.params);
        const submission = GrantReceiptRequest.parse(request.body);

        return services.receipts.grant(await callers.accountIdOf(request), baseId, submission);
    });
}
