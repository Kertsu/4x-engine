import { z } from "zod";

import { BaseParams, IdSchema } from "../shared/requests.js";
import type { RouteContext } from "../shared/route-context.js";

const UpdateProfileRequest = z.strictObject({
    name: z.string().optional(),
    avatar: IdSchema.optional(),
    frame: IdSchema.nullable().optional(),
    motto: z.string().nullable().optional(),
});

export function registerProfileRoutes({ app, services: { profiles }, callers }: RouteContext) {
    app.get("/bases/:baseId/profile", async (request) => {
        const { baseId } = BaseParams.parse(request.params);
        await callers.accountIdOf(request);
        return profiles.getProfile(baseId);
    });

    app.get("/bases/:baseId/profile/unlocks", async (request) => {
        const { baseId } = BaseParams.parse(request.params);
        return profiles.getUnlocks(await callers.accountIdOf(request), baseId);
    });

    app.patch("/bases/:baseId/profile", async (request) => {
        const { baseId } = BaseParams.parse(request.params);
        const changes = UpdateProfileRequest.parse(request.body);
        return profiles.updateProfile(await callers.accountIdOf(request), baseId, changes);
    });
}
