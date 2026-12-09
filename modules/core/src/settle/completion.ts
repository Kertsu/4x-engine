import type { Colony } from "../colony/colony.js";

/** A change due at `at`: a job that finishes, a march that arrives or returns, an attack that lands. */
export type Completion = { at: Date; apply: (colony: Colony) => Colony };
