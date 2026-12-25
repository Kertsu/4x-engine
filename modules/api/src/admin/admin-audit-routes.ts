import { ADMIN_ACTIONS } from "@4x-engine/core";
import { z } from "zod";

import { AdminActorSchema } from "../security/admin-access.js";
import { CursorTimeSchema, UuidOrTextSchema, UuidSchema } from "../shared/requests.js";
import type { RouteContext } from "../shared/route-context.js";

const ListAuditRequest = z.object({
    targetType: z.enum(Object.values(ADMIN_ACTIONS)).optional(),
    targetId: UuidOrTextSchema.optional(),
    actor: AdminActorSchema.optional(),
    /** The `next` of the page before: `<at ISO>/<id>`. */
    after: z
        .string()
        .transform((cursor) => cursor.split("/"))
        .pipe(z.tuple([CursorTimeSchema, UuidSchema]))
        .optional(),
});

/** What operators changed, for operators only (see docs/getting-started.md#admin-audit-log). */
export function registerAdminAuditRoutes({ app, services }: RouteContext) {
    app.get("/admin/audit", async (request) => {
        const { after, ...filter } = ListAuditRequest.parse(request.query);

        const { entries, next } = await services.adminAudit.list(
            filter,
            after ? { at: after[0], id: after[1] } : null
        );
        return { entries, next: next && `${next.at.toISOString()}/${next.id}` };
    });
}
