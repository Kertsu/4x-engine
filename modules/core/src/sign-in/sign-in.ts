import type { ContentPack, SignInPack } from "../content/content-pack.js";
import { gameDayAt } from "../shared/time.js";

export type SignInProgress = { streak: number; lastClaimedAt: Date };

export type SignInStatus = {
    streak: number;
    claimedToday: boolean;
    nextReward: SignInPack["days"][number] | null;
};

/** Projects the active streak and the next claim, without changing saved progress. */
export function signInStatus(
    pack: ContentPack,
    progress: SignInProgress | null,
    now: Date
): SignInStatus {
    const { signIn } = pack;
    if (!signIn) {
        return { streak: 0, claimedToday: false, nextReward: null };
    }

    const resetHour = pack.vip?.dayResetHourUtc;
    const daysSinceClaim = progress
        ? gameDayAt(now, resetHour) - gameDayAt(progress.lastClaimedAt, resetHour)
        : Infinity;
    const streak = progress && daysSinceClaim - 1 <= signIn.graceDays ? progress.streak : 0;
    const rewardIndex =
        signIn.afterLast === "cycle"
            ? streak % signIn.days.length
            : Math.min(streak, signIn.days.length - 1);

    return { streak, claimedToday: daysSinceClaim === 0, nextReward: signIn.days[rewardIndex] };
}
