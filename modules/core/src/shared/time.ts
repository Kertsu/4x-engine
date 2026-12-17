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

/** Orders dates oldest first, for `toSorted`. */
export function compareDates(left: Date, right: Date): number {
    return left.getTime() - right.getTime();
}
