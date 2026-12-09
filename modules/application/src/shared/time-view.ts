/** A job's or perk's times as a client sees them: ISO strings. */
export type TimesView = { startedAt: string; endsAt: string };

export function toTimesView(timed: { startedAt: Date; endsAt: Date }): TimesView {
    return { startedAt: timed.startedAt.toISOString(), endsAt: timed.endsAt.toISOString() };
}
