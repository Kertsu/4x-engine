export const MS_PER_SECOND = 1000;
export const SECONDS_PER_HOUR = 3600;
export const HOURS_PER_DAY = 24;
export const SECONDS_PER_DAY = HOURS_PER_DAY * SECONDS_PER_HOUR;
export const MS_PER_HOUR = SECONDS_PER_HOUR * MS_PER_SECOND;
export const MS_PER_DAY = HOURS_PER_DAY * MS_PER_HOUR;

export function addSeconds(date: Date, seconds: number): Date {
    return new Date(date.getTime() + seconds * MS_PER_SECOND);
}

export function addMilliseconds(date: Date, milliseconds: number): Date {
    return new Date(date.getTime() + milliseconds);
}

/** The last time that can be saved: Postgres doesn't read a Date's text past the year 9999. */
export const LAST_TIME = new Date("9999-12-31T23:59:59.999Z");

/** `time`, or LAST_TIME when it is later or past what a Date can hold. */
export function capTime(time: Date): Date {
    return time <= LAST_TIME ? time : LAST_TIME;
}

/** The latest of these times. */
export function latestDate(first: Date, ...others: ReadonlyArray<Date>): Date {
    return others.reduce((latest, other) => (other > latest ? other : latest), first);
}

/** Orders dates oldest first, for `toSorted`. */
export function compareDates(left: Date, right: Date): number {
    return left.getTime() - right.getTime();
}
