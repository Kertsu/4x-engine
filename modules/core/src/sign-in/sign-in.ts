import type { ContentPack, SignInPack } from "../content/content-pack.js";
import { doneInPeriodOrLater, gameDaysBetween } from "../game-time/game-time.js";

export type SignInProgress = { streak: number; lastClaimedAt: Date };

export type SignInStatus = {
    streak: number;
    claimedToday: boolean;
    nextReward: SignInPack["days"][number] | null;
};

/**
 * Projects the active streak and the next claim, without changing saved progress. A claim on a
 * later game day than `now`'s, by a server whose clock is ahead, counts as today's (see
 * doneInPeriodOrLater) and keeps its streak.
 */
export function signInStatus(
    pack: ContentPack,
    progress: SignInProgress | null,
    now: Date
): SignInStatus {
    const { signIn } = pack;
    if (!signIn) {
        return { streak: 0, claimedToday: false, nextReward: null };
    }

    const daysSinceClaim = progress
        ? gameDaysBetween(pack.time, progress.lastClaimedAt, now)
        : Infinity;
    const streak = progress && daysSinceClaim - 1 <= signIn.graceDays ? progress.streak : 0;
    const rewardIndex =
        signIn.afterLast === "cycle"
            ? streak % signIn.days.length
            : Math.min(streak, signIn.days.length - 1);

    const claimedToday =
        progress !== null && doneInPeriodOrLater("daily", pack.time, progress.lastClaimedAt, now);

    return { streak, claimedToday, nextReward: signIn.days[rewardIndex] };
}
