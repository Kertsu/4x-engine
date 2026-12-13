import type { Colony } from "../colony/colony.js";
import { markRead } from "./report.js";

/** Marks the given reports read, or every report with "all". Unknown ids are ignored. */
export function markReportsRead(colony: Colony, ids: Array<string> | "all"): Colony {
    return { ...colony, reports: markRead(colony.reports, ids) };
}
