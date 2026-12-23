import {
    parseClientPlatform,
    parseClientVersion,
    type ClientPlatform,
    type ClientVersion,
} from "@4x-engine/core";
import type { FastifyRequest } from "fastify";

/** Which app sent a request, as far as it says: null for a header that is missing or malformed. */
export type ClientHeaders = { platform: ClientPlatform | null; version: ClientVersion | null };

/**
 * Reads `X-Client-Platform` (`ios`, `android`, `web` or `other`, in any case) and
 * `X-Client-Version` (such as `1.4.0`, see `parseClientVersion`). A header that is missing,
 * malformed or sent twice counts as missing, since apps that don't send them must keep working.
 * Spaces around a value are no part of it. Throws nothing.
 */
export function clientHeadersOf({ headers }: Pick<FastifyRequest, "headers">): ClientHeaders {
    const platform = headerText(headers["x-client-platform"]);
    const version = headerText(headers["x-client-version"]);

    return {
        platform: platform === null ? null : parseClientPlatform(platform),
        version: version === null ? null : parseClientVersion(version),
    };
}

/** The value of a header sent once. Node joins a repeated one with commas, which no value has. */
function headerText(value: string | ReadonlyArray<string> | undefined): string | null {
    return typeof value === "string" ? value.trim() : null;
}
