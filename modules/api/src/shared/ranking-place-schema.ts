import { z } from "zod";

import { CursorTimeSchema } from "./requests.js";

/**
 * The `next` of a leaderboard's page, `<points>/<reachedAt or nothing>/<id>`, as a place in its
 * order. The id may hold any character but the one Postgres can't store.
 */
export function rankingPlaceSchema<Points, Id>({
    points,
    id,
}: {
    points: z.ZodType<Points, string>;
    id: z.ZodType<Id, string>;
}) {
    return z
        .string()
        .regex(/^[^/]*\/[^/]*\/[^\0]+$/)
        .transform((cursor) => {
            const [first, reachedAt, ...rest] = cursor.split("/");
            return { points: first, reachedAt: reachedAt || null, id: rest.join("/") };
        })
        .pipe(z.object({ points, reachedAt: CursorTimeSchema.nullable(), id }));
}
