import { z } from "zod";

import { parseClientVersion } from "../client/client-version.js";
import { ContentErrors } from "./content-pack.js";
import { id } from "./content-schemas.js";

/** Read as apps send theirs, so that the floor and the app's version compare by one rule. */
const clientVersion = z
    .string()
    .refine(
        (text) => parseClientVersion(text) !== null,
        'a client version is numbers with dots between them, such as "1.4.0", in at most 32 characters'
    );

const PackInfoSchema = z.strictObject({
    /** Names the game. A database only ever runs packs with the same id. */
    id,
    /** Free-form, and new for every change to the pack. */
    version: z.string().regex(/^\S(.*\S)?$/, "a version is one line without spaces around it"),
    /** Files clients never get to see, as paths inside the pack: `events/raid.json`. */
    serverOnly: z.array(z.string()).default([]),
    /** The oldest app version that understands this pack, for each platform that has one. */
    minClientVersion: z
        .strictObject({
            ios: clientVersion.optional(),
            android: clientVersion.optional(),
            web: clientVersion.optional(),
        })
        .default({}),
});

/** What `pack.json` says about the pack itself. */
export type PackInfo = z.infer<typeof PackInfoSchema>;

/** What clients may read of `pack.json`: not which files they don't get. */
export type ClientPackInfo = Pick<PackInfo, "id" | "version" | "minClientVersion">;

/**
 * Kinds whose files clients never get, as one file or a folder, whether `serverOnly` names them or
 * not: they can hold chances a pack hides. `shops` is kept for rotating shops.
 */
const ALWAYS_SERVER_ONLY_KINDS: ReadonlyArray<string> = ["drops", "shops"];

/** Whether clients must not see the pack file at `path`, such as `drops/eggs.json`. */
export function isServerOnly(info: PackInfo, path: string): boolean {
    return (
        info.serverOnly.includes(path) ||
        ALWAYS_SERVER_ONLY_KINDS.some(
            (kind) => path === `${kind}.json` || path.startsWith(`${kind}/`)
        )
    );
}

/** The part of `pack.json` clients get. Only named fields, so a new field stays on the server. */
export function clientPackInfo(info: PackInfo): ClientPackInfo {
    return { id: info.id, version: info.version, minClientVersion: info.minClientVersion };
}

/**
 * Validates an already-parsed `pack.json`. `contentFiles` are the paths of the pack's other files,
 * which `serverOnly` may name.
 *
 * Throws `INVALID_CONTENT_PACK`, listing every problem, when it fails validation.
 */
export function parsePackInfo(json: unknown, contentFiles: ReadonlyArray<string>): PackInfo {
    const result = PackInfoSchema.superRefine(({ serverOnly }, ctx) => {
        serverOnly.forEach((file, index) => {
            if (!contentFiles.includes(file)) {
                ctx.addIssue({
                    code: "custom",
                    path: ["serverOnly", index],
                    message: `"${file}" is no content file of this pack`,
                });
            }
        });
    }).safeParse(json);

    if (!result.success) {
        throw ContentErrors.INVALID_CONTENT_PACK(
            `invalid content pack, in pack.json:\n${z.prettifyError(result.error)}`
        );
    }

    return result.data;
}
