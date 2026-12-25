import { z } from "zod";

import { rankingPlaceSchema } from "../shared/ranking-place-schema.js";
import { BaseParams, UuidSchema } from "../shared/requests.js";
import type { RouteContext } from "../shared/route-context.js";

/** A power with its decimals, with room for the sum of any alliance. */
const PowerSchema = z.string().regex(/^\d{1,30}(\.\d{1,3})?$/);

const PowerLeaderboardQuery = z.object({
    scope: z.enum(["base", "alliance"]).default("base"),
    after: rankingPlaceSchema({ points: PowerSchema, id: UuidSchema }).optional(),
});

export function registerPowerLeaderboardRoutes({ app, services, callers }: RouteContext) {
    app.get("/bases/:baseId/leaderboards/power", async (request) => {
        const { baseId } = BaseParams.parse(request.params);
        const { scope, after } = PowerLeaderboardQuery.parse(request.query);
        const accountId = await callers.accountIdOf(request);

        return scope === "base"
            ? services.powerLeaderboard.rankBases(accountId, baseId, after)
            : services.powerLeaderboard.rankAlliances(accountId, baseId, after);
    });
}
