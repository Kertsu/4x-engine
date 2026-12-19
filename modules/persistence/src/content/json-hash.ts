import { createHash } from "node:crypto";

/**
 * The SHA-256 of what a JSON file says, in hex. Key order, whitespace, line endings and how a
 * number or character is written (`1.0` or `1`) make no difference. The order of a list does, and
 * so do texts that only look the same (`é` as one character or as two), because the engine tells
 * them apart.
 *
 * Databases keep these hashes for good: if one changes for the same file, every game's next boot
 * is refused.
 */
export function hashJson(json: unknown): string {
    return createHash("sha256").update(canonicalJson(json)).digest("hex");
}

/**
 * JSON without whitespace and with sorted keys: the text `hashJson` hashes, as UTF-8. The sort is
 * by code unit, so no locale matters.
 */
export function canonicalJson(value: unknown): string {
    if (Array.isArray(value)) {
        return `[${value.map(canonicalJson).join(",")}]`;
    }
    if (typeof value === "object" && value !== null) {
        const fields = Object.entries(value)
            .toSorted(([left], [right]) => (left < right ? -1 : 1))
            .map(([key, field]) => `${JSON.stringify(key)}:${canonicalJson(field)}`);
        return `{${fields.join(",")}}`;
    }

    return JSON.stringify(value);
}
