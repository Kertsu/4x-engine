import type { Base } from "../base/base.js";
import { markRead } from "./report.js";

/** Marks the given reports read, or every report with "all". Unknown ids are ignored. */
export function markReportsRead(base: Base, ids: Array<string> | "all"): Base {
    return { ...base, reports: markRead(base.reports, ids) };
}
