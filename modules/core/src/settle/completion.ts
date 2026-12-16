import type { Base } from "../base/base.js";

/** A change due at `at`: a job that finishes, a march that arrives or returns, an attack that lands. */
export type Completion = { at: Date; apply: (base: Base) => Base };
