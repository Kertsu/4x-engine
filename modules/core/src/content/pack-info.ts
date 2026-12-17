import { z } from "zod";

import { ContentErrors } from "./content-pack.js";
import { id } from "./content-schemas.js";

const clientVersion = z.string().regex(/^\d+(\.\d+)*$/, 'a client version looks like "1.4.0"');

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
