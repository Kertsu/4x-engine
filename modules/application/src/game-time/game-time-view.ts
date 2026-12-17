/** The engine's time at `asOf`, and when its game day, week and month end. ISO strings. */
export type GameTimeView = {
    asOf: string;
    dayEndsAt: string;
    weekEndsAt: string;
    monthEndsAt: string;
};
