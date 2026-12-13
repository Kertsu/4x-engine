import type { Colony } from "../colony/colony.js";
import { creditRewards, type RewardCredit } from "../colony/reward.js";
import type { ContentPack } from "../content/content-pack.js";
import { recordColonyFact } from "../fact/record-fact.js";
import { fileReport } from "../report/report.js";
import { awardVipPoints } from "../vip/vip-commands.js";
import { SignInErrors } from "./sign-in-errors.js";
import { signInStatus } from "./sign-in.js";

export type SignInClaim = RewardCredit & { streak: number; vipPoints: number };

/** Claims on a settled colony. Throws `SIGN_IN_DISABLED` without a ladder or `ALREADY_SIGNED_IN` on the same game day. */
export function claimSignIn(pack: ContentPack, colony: Colony, now: Date): SignInClaim {
    const status = signInStatus(pack, colony.signIn, now);
    if (!status.nextReward) {
        throw SignInErrors.SIGN_IN_DISABLED();
    }
    if (status.claimedToday) {
        throw SignInErrors.ALREADY_SIGNED_IN();
    }

    const streak = status.streak + 1;
    const signedIn = { ...colony, signIn: { streak, lastClaimedAt: now } };
    const { reward, vipPoints = 0 } = status.nextReward;
    const { colony: credited, ...credit } = creditRewards(pack, signedIn, reward ? [reward] : []);
    const awarded = awardVipPoints(pack, credited, vipPoints, now);

    const attributes = { streak };
    const scored = recordColonyFact(pack, awarded, {
        kind: "signIn.claimed",
        occurredAt: now,
        attributes,
    });
    return {
        ...credit,
        streak,
        vipPoints,
        colony: {
            ...scored,
            reports: fileReport(scored.reports, {
                id: `sign-in:${now.toISOString()}`,
                type: "signIn.claimed",
                at: now,
                payload: attributes,
            }),
        },
    };
}
