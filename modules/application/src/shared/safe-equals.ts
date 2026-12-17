import { createHash, timingSafeEqual } from "node:crypto";

/**
 * Compares a secret with what a caller sent in constant time, so a wrong guess leaks nothing about
 * the right one, not even how long it is: both are hashed first, to digests of the same length.
 */
export function safeEquals(expected: string, given: string): boolean {
    return timingSafeEqual(digestOf(expected), digestOf(given));
}

function digestOf(text: string): Buffer {
    return createHash("sha256").update(text).digest();
}
