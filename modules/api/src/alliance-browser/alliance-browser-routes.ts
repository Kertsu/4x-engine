import type { AllianceBrowserPageCursor } from "@4x-engine/application";
import { z } from "zod";

import { BaseParams, CursorTimeSchema } from "../shared/requests.js";
import type { RouteContext } from "../shared/route-context.js";

/**
 * The `next` of a page, `<tag match, 1 or 0>/<members>/<createdAt>/<id>/<search>`. The search is in
 * base64url, so that it needs no escaping in a URL, and empty for none.
 */
const BrowserCursor = z
    .string()
    .transform((cursor) => cursor.split("/"))
    .pipe(
        z.tuple([
            z.enum(["0", "1"]),
            // Nine digits always fit an integer of Postgres.
            z.string().regex(/^\d{1,9}$/),
            CursorTimeSchema,
            z.uuid(),
            z.base64url(),
        ])
    )
    .transform(([tagMatch, memberCount, createdAt, id, search]): AllianceBrowserPageCursor => ({
        tagMatch: tagMatch === "1",
        memberCount: Number(memberCount),
        createdAt,
        id,
        search: search === "" ? null : Buffer.from(search, "base64url").toString(),
    }));

const BrowseAlliancesRequest = z.object({
    q: z.string().optional(),
    after: BrowserCursor.optional(),
});

function formatCursor(cursor: AllianceBrowserPageCursor): string {
    return [
        cursor.tagMatch ? "1" : "0",
        cursor.memberCount,
        cursor.createdAt.toISOString(),
        cursor.id,
        Buffer.from(cursor.search ?? "").toString("base64url"),
    ].join("/");
}

export function registerAllianceBrowserRoutes({ app, services, callers }: RouteContext) {
    app.get("/bases/:baseId/alliances", async (request, reply) => {
        const { baseId } = BaseParams.parse(request.params);
        const { q, after } = BrowseAlliancesRequest.parse(request.query);
        const accountId = await callers.accountIdOf(request);
        const { alliances, next } = await services.allianceBrowser.listAlliances(
            accountId,
            baseId,
            { query: q, after }
        );

        return reply
            .header("Cache-Control", "no-store")
            .send({ alliances, next: next && formatCursor(next) });
    });
}
