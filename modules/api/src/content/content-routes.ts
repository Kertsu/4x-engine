import { PackErrors, type ClientPack } from "@4x-engine/core";
import type { FastifyInstance } from "fastify";

import type { RouteContext } from "../shared/route-context.js";
import { chooseEncoding, compressPackFiles } from "./pack-file-bodies.js";

/** The routes of the pack's files, in one place for checks that treat them apart. */
export const CONTENT_ROUTES = {
    manifest: "/content/manifest",
    file: "/content/files/:hash",
} as const;

/** The header that names the pack, by its manifest's hash, on every answer. */
export const PACK_HASH_HEADER = "x-pack-hash";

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

/**
 * Puts `X-Pack-Hash: <hash>` and `Cache-Control: no-store` on every answer, also an error, an
 * unknown route and one without a body, but for those a route lets caches keep, such as a file:
 * a cache would hand out the header of an older pack with it. On the connection's own answer,
 * because Fastify answers some requests before any hook runs (while it stops, or for a URL it can't
 * read); and in a hook as well, for requests that `app.inject` sends past the server. Node's own
 * answers to requests it can't parse at all get neither.
 */
export function sendPackHash(app: FastifyInstance, hash: string) {
    app.server.prependListener("request", (_request, response) => {
        response.setHeader(PACK_HASH_HEADER, hash);
        response.setHeader("cache-control", NOT_STORED);
    });
    app.addHook("onSend", async (_request, reply) => {
        const cacheControl = reply.getHeader("cache-control");
        if (cacheControl === undefined || cacheControl === NOT_STORED) {
            reply.header(PACK_HASH_HEADER, hash).header("cache-control", NOT_STORED);
        } else {
            // Also from the connection's answer.
            reply.removeHeader(PACK_HASH_HEADER);
        }
    });
}
