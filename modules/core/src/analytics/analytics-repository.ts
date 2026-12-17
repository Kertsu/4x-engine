import type { NewAnalyticsEvent } from "./analytics.js";

export type AnalyticsRepository = {
    /**
     * Writes the events in the current transaction, in this order, leaving out the kinds that are
     * switched off. Sends nothing when none is left.
     */
    append(events: ReadonlyArray<NewAnalyticsEvent>): Promise<void>;
};
