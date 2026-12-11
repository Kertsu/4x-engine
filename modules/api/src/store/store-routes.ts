import { ColonyParams, IdSchema } from "../shared/requests.js";
import type { RouteContext } from "../shared/route-context.js";

const OfferParams = ColonyParams.extend({ offerId: IdSchema });

/** A colony's store: its offers, and buying one. */
export function registerStoreRoutes({ app, services, callers }: RouteContext) {
    const store = services.store;

    app.get("/colonies/:colonyId/store", async (request) => {
        const { colonyId } = ColonyParams.parse(request.params);

        return store.getStore(await callers.accountIdOf(request), colonyId);
    });

    app.post("/colonies/:colonyId/store/:offerId/purchase", async (request) => {
        const { colonyId, offerId } = OfferParams.parse(request.params);

        return store.purchase(await callers.accountIdOf(request), colonyId, offerId);
    });
}
