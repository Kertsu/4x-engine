import { BaseParams, IdSchema } from "../shared/requests.js";
import type { RouteContext } from "../shared/route-context.js";

const OfferParams = BaseParams.extend({ offerId: IdSchema });

/** A base's store: its offers, and buying one. */
export function registerStoreRoutes({ app, services, callers }: RouteContext) {
    const store = services.store;

    app.get("/bases/:baseId/store", async (request) => {
        const { baseId } = BaseParams.parse(request.params);

        return store.getStore(await callers.accountIdOf(request), baseId);
    });

    app.post("/bases/:baseId/store/:offerId/purchase", async (request) => {
        const { baseId, offerId } = OfferParams.parse(request.params);

        return store.purchase(await callers.accountIdOf(request), baseId, offerId);
    });
}
