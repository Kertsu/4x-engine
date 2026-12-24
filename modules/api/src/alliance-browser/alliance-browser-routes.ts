import type { AllianceBrowserPageCursor } from "@4x-engine/application";
import { z } from "zod";

import { BaseParams, CursorTimeSchema, UuidSchema } from "../shared/requests.js";
import type { RouteContext } from "../shared/route-context.js";

/** `<createdAt to the millisecond><two digits: how many decimals the power has><its digits>Z`. */
const TIME_AND_POWER = /^(.+\.\d{3})(\d{2})(\d+)Z$/;

/** The time in a cursor, and the power in the digits after its milliseconds, null without any. */
const TimeAndPower = z
    .string()
    .transform((text) => {
        const [, time, decimals, digits] = TIME_AND_POWER.exec(text) ?? [];
        return digits === undefined
            ? { createdAt: text, power: null }
            : { createdAt: `${time}Z`, power: withDecimals(digits, Number(decimals)) };
    })
    .pipe(z.object({ createdAt: CursorTimeSchema, power: z.string().nullable() }));

/**
 * The `next` of a page, `<tag match, 1 or 0>/<members>/<createdAt and power>/<id>/<search>`. The
 * search is in base64url, so that it needs no escaping in a URL, and empty for none.
 *
 * The power has no part of its own because a server of the version before, which may get the cursor
 * during a deploy, refuses one with more parts. It reads the power as a fraction of a millisecond,
 * which it ignores, and goes on in its own order. Its cursors have no power.
 */
const BrowserCursor = z
    .string()
    .transform((cursor) => cursor.split("/"))
    .pipe(
        z.tuple([
            z.enum(["0", "1"]),
            // Nine digits always fit an integer of Postgres.
            z.string().regex(/^\d{1,9}$/),
            TimeAndPower,
            UuidSchema,
            z.base64url(),
        ])
    )
    .transform(
        ([tagMatch, memberCount, { createdAt, power }, id, search]): AllianceBrowserPageCursor => ({
            tagMatch: tagMatch === "1",
            memberCount: Number(memberCount),
            createdAt,
            power,
            id,
            search: search === "" ? null : Buffer.from(search, "base64url").toString(),
        })
    );

const BrowseAlliancesRequest = z.object({
    q: z.string().optional(),
    after: BrowserCursor.optional(),
});

function formatCursor(cursor: AllianceBrowserPageCursor): string {
    return [
        cursor.tagMatch ? "1" : "0",
        cursor.memberCount,
        formatTimeAndPower(cursor),
        cursor.id,
        Buffer.from(cursor.search ?? "").toString("base64url"),
    ].join("/");
}

function formatTimeAndPower({ createdAt, power }: AllianceBrowserPageCursor): string {
    const time = createdAt.toISOString();
    if (power === null) {
        return time;
    }

    const [whole, fraction = ""] = power.split(".");
    const decimals = String(fraction.length).padStart(2, "0");
    return time.replace("Z", `${decimals}${whole}${fraction}Z`);
}

/** The number whose last `decimals` digits are its decimals: 105 with 1 is 10.5. */
function withDecimals(digits: string, decimals: number): string {
    const padded = digits.padStart(decimals + 1, "0");
    const point = padded.length - decimals;

    return `${padded.slice(0, point)}.${padded.slice(point)}`;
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
