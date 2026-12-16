import type { Base } from "../base/base.js";
import { creditRewards, type RewardCredit } from "../base/reward.js";
import type { ContentPack } from "../content/content-pack.js";
import { recordBaseFact } from "../fact/record-fact.js";
import { fileReport } from "../report/report.js";
import { awardVipPoints } from "../vip/vip-commands.js";
import { SignInErrors } from "./sign-in-errors.js";
import { signInStatus } from "./sign-in.js";

export type SignInClaim = RewardCredit & { streak: number; vipPoints: number };

/** Claims on a settled base. Throws `SIGN_IN_DISABLED` without a ladder or `ALREADY_SIGNED_IN` on the same game day. */
export function claimSignIn(pack: ContentPack, base: Base, now: Date): SignInClaim {
    const status = signInStatus(pack, base.signIn, now);
    if (!status.nextReward) {
        throw SignInErrors.SIGN_IN_DISABLED();
    }
    if (status.claimedToday) {
        throw SignInErrors.ALREADY_SIGNED_IN();
    }

    const streak = status.streak + 1;
    const signedIn = { ...base, signIn: { streak, lastClaimedAt: now } };
    const { reward, vipPoints = 0 } = status.nextReward;
    const { base: credited, ...credit } = creditRewards(pack, signedIn, reward ? [reward] : []);
    const awarded = awardVipPoints(pack, credited, vipPoints, now);

    const attributes = { streak };
    const scored = recordBaseFact(pack, awarded, {
        kind: "signIn.claimed",
        occurredAt: now,
        attributes,
    });
    return {
        ...credit,
        streak,
        vipPoints,
        base: {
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
