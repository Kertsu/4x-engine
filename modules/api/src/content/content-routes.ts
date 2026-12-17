import { PackErrors, type ClientPack } from "@4x-engine/core";

import type { RouteContext } from "../shared/route-context.js";
import { chooseEncoding, compressPackFiles } from "./pack-file-bodies.js";

/** The routes of the pack's files, in one place for checks that treat them apart. */
export const CONTENT_ROUTES = {
    manifest: "/content/manifest",
    file: "/content/files/:hash",
} as const;

/** A file's key is the hash of its bytes, so the same URL always gets the same answer. */
const IMMUTABLE = "public, max-age=31536000, immutable";

/** The manifest changes with the pack, and a missing file may come with the next one. */
const NOT_STORED = "no-store";

/**
 * Serves `pack`: its manifest to signed-in players, and each file to anyone by its key, from
 * bodies compressed now. Throws nothing.
 */
export function registerContentRoutes({ app, callers }: RouteContext, pack: ClientPack) {
    const bodies = compressPackFiles(pack);

    app.get(CONTENT_ROUTES.manifest, async (request, reply) => {
        await callers.accountIdOf(request);

        return reply.header("cache-control", NOT_STORED).send(pack.manifest);
    });

    // No session to check: clients already get every file, and caches in between may keep them.
    app.get<{ Params: { hash: string } }>(CONTENT_ROUTES.file, (request, reply) => {
        const file = bodies.get(request.params.hash);
        if (!file) {
            reply.header("cache-control", NOT_STORED);
            throw PackErrors.UNKNOWN_PACK_FILE();
        }

        const encoding = chooseEncoding(request.headers["accept-encoding"], file);
        if (encoding !== "identity") {
            reply.header("content-encoding", encoding);
        }

        return reply
            .header("vary", "accept-encoding")
            .header("cache-control", IMMUTABLE)
            .type("application/json; charset=utf-8")
            .send(file[encoding]);
    });
}
