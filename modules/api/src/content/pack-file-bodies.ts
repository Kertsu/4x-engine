import { brotliCompressSync, constants, gzipSync } from "node:zlib";

import type { ClientPack } from "@4x-engine/core";

/** How a body may be sent, best first. `identity` is the body as it is, and every file has it. */
const ENCODINGS = ["br", "gzip", "identity"] as const;

export type Encoding = (typeof ENCODINGS)[number];

/** One file, ready to send in each encoding that makes it smaller. */
export type PackFileBodies = Partial<Record<Encoding, Buffer>> & { identity: Buffer };

/**
 * Brotli's best quality takes about 2 seconds per megabyte; this one takes about a twentieth of
 * that, and its bodies are about 40% larger. Boot pays it once for every file.
 */
const BROTLI_QUALITY = 9;

/** Compresses every file of `pack` once, so a request only picks a body. Throws nothing. */
export function compressPackFiles(pack: ClientPack): ReadonlyMap<string, PackFileBodies> {
    const bodies = new Map<string, PackFileBodies>();
    for (const [key, text] of pack.files) {
        const identity = exactCopy(Buffer.from(text, "utf8"));
        const compressed = {
            br: exactCopy(
                brotliCompressSync(identity, {
                    params: {
                        [constants.BROTLI_PARAM_QUALITY]: BROTLI_QUALITY,
                        [constants.BROTLI_PARAM_MODE]: constants.BROTLI_MODE_TEXT,
                        [constants.BROTLI_PARAM_SIZE_HINT]: identity.length,
                    },
                })
            ),
            gzip: exactCopy(gzipSync(identity)),
        };
        bodies.set(key, {
            identity,
            // A small file can grow; then it is only sent as it is.
            ...(compressed.br.length < identity.length ? { br: compressed.br } : {}),
            ...(compressed.gzip.length < identity.length ? { gzip: compressed.gzip } : {}),
        });
    }

    return bodies;
}

/**
 * `bytes` in memory of its own size. A small buffer, and a body from zlib, is a view of a block of
 * 64 KiB that it would keep for as long as the server runs.
 */
function exactCopy(bytes: Buffer): Buffer {
    const copy = Buffer.allocUnsafeSlow(bytes.length);
    bytes.copy(copy);

    return copy;
}

/**
 * The encoding to send `bodies` in, by an `Accept-Encoding` header: the one with the highest
 * weight among those the file has, `br` before `gzip` before the body as it is at the same weight.
 * A client that accepts no compression gets the body as it is, also when it refuses that
 * (`identity;q=0`), rather than nothing.
 */
export function chooseEncoding(
    acceptEncoding: string | undefined,
    bodies: PackFileBodies
): Encoding {
    const weights = new Map<string, number>();
    for (const part of (acceptEncoding ?? "").split(",")) {
        const [name = "", ...parameters] = part.split(";").map((item) => item.trim().toLowerCase());
        const quality = parameters.find((parameter) => parameter.startsWith("q="));
        const weight = quality === undefined ? 1 : Number(quality.slice("q=".length));
        if (name !== "") {
            weights.set(name, Number.isFinite(weight) ? weight : 0);
        }
    }
    // `*` stands for any compression not named; the body as it is is the fallback anyway.
    const weightOf = (encoding: Encoding) =>
        weights.get(encoding) ?? (encoding === "identity" ? 0 : (weights.get("*") ?? 0));

    // ENCODINGS is best first, and the sort keeps that order between equal weights.
    const [best] = ENCODINGS.filter(
        (encoding) => bodies[encoding] !== undefined && weightOf(encoding) > 0
    ).toSorted((left, right) => weightOf(right) - weightOf(left));

    return best ?? "identity";
}
