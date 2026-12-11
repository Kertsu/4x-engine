import { z } from "zod";

import { ColonyParams } from "../shared/requests.js";
import type { RouteContext } from "../shared/route-context.js";

const AssignGroupRequest = z.object({ groupId: z.string().min(1).max(100).nullable() });

/** Groups, for operators only: they check a token of their own, not an account. */
export function registerGroupAdminRoutes(
    { app, services }: RouteContext,
    requireAdmin: (authorization: string | undefined) => void
) {
    app.put("/admin/colonies/:colonyId/group", async (request) => {
        requireAdmin(request.headers.authorization);
        const { colonyId } = ColonyParams.parse(request.params);
        const { groupId } = AssignGroupRequest.parse(request.body);

        return services.groups.assignGroup(colonyId, groupId);
    });
}
