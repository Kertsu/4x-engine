import { z } from "zod";

import { IdSchema } from "../shared/requests.js";
import type { RouteContext } from "../shared/route-context.js";

const DropParams = z.object({ dropId: IdSchema });

export function registerDropRoutes({ app, services, callers }: RouteContext) {
    app.get("/drops/:dropId", async (request) => {
        const { dropId } = DropParams.parse(request.params);
        await callers.accountIdOf(request);

        return services.drops.getChances(dropId);
    });
}
