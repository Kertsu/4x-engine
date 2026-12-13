import { z } from "zod";

import { ColonyParams, IdSchema } from "../shared/requests.js";
import type { RouteContext } from "../shared/route-context.js";

const UpdateProfileRequest = z.strictObject({
    name: z.string().optional(),
    avatar: IdSchema.optional(),
    frame: IdSchema.nullable().optional(),
    motto: z.string().nullable().optional(),
});

export function registerProfileRoutes({ app, services: { profiles }, callers }: RouteContext) {
    app.get("/colonies/:colonyId/profile", async (request) => {
        const { colonyId } = ColonyParams.parse(request.params);
        await callers.accountIdOf(request);
        return profiles.getProfile(colonyId);
    });

    app.get("/colonies/:colonyId/profile/unlocks", async (request) => {
        const { colonyId } = ColonyParams.parse(request.params);
        return profiles.getUnlocks(await callers.accountIdOf(request), colonyId);
    });

    app.patch("/colonies/:colonyId/profile", async (request) => {
        const { colonyId } = ColonyParams.parse(request.params);
        const changes = UpdateProfileRequest.parse(request.body);
        return profiles.updateProfile(await callers.accountIdOf(request), colonyId, changes);
    });
}
