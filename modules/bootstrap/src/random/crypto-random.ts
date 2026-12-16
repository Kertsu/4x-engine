import { randomInt } from "node:crypto";

import type { RandomSource } from "@4x-engine/core";

/** The server's own luck, cryptographically secure and unbiased; tests pass a fixed one instead. */
export const cryptoRandom: RandomSource = { below: (limit) => randomInt(limit) };
