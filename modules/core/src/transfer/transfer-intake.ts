import { grantSourcesOf, type NarrowedPack } from "../base/grant-sources.js";
import { unsettledGrantsAt, type GrantState } from "../base/grants.js";
import type { ContentPack, TimeSettings } from "../content/content-pack.js";
import { gamePeriodAt } from "../game-time/game-time.js";
import { total } from "../shared/amounts.js";
import { ReceiverIntakeReached } from "./transfer-errors.js";
import type { Transfer } from "./transfer.js";

/**
 * What was sent to a base on one game day, after tax and all resources together: `day` is the
 * start of that day. It counts from the dispatch, so a shipment still on its way is in it.
 */
export type TransferIntake = { day: Date; received: number };

/** What a base's `transferIntake` depends on in this pack. The same for every base: ask it once. */
export function intakeSourcesOf(pack: ContentPack): NarrowedPack {
    return grantSourcesOf(pack, ({ transferIntake }) => transferIntake !== undefined);
}

/**
 * The intake of the game day that counts at `at`, as far as `counted` tells: nothing yet when that
 * is from an earlier day. A later one is from a server whose clock is ahead: its day is the one
 * that counts, so a server that is behind never starts the day before again.
 */
export function intakeAt(
    time: TimeSettings,
    counted: TransferIntake | null,
    at: Date
): TransferIntake {
    const { startsAt } = gamePeriodAt("daily", time, at);
    return counted && counted.day >= startsAt ? counted : { day: startsAt, received: 0 };
}

/**
 * How much the base may still receive on the game day at `at`, never below 0, or null without a
 * limit. The base needn't be settled to `at` (see unsettledGrantsAt).
 */
export function intakeLeftAt(
    pack: ContentPack,
    base: GrantState,
    counted: TransferIntake | null,
    at: Date
): number | null {
    const limit = unsettledGrantsAt(pack, base, at).transferIntake;
    return limit === null ? null : Math.max(0, limit - intakeAt(pack.time, counted, at).received);
}

/**
 * What the receiver has received with this new shipment. It counts also for a base without a limit,
 * so one that gets a limit later that day has what came before counted.
 *
 * Throws `RECEIVER_INTAKE_REACHED` when more would arrive, after tax, than it may still receive.
 */
export function countIntake(
    pack: ContentPack,
    { base, counted }: { base: GrantState; counted: TransferIntake | null },
    { delivered, sentAt }: Pick<Transfer, "delivered" | "sentAt">
): TransferIntake {
    const intakeLeft = intakeLeftAt(pack, base, counted, sentAt);
    const arriving = total(delivered);
    if (intakeLeft !== null && arriving > intakeLeft) {
        throw new ReceiverIntakeReached(intakeLeft);
    }

    const { day, received } = intakeAt(pack.time, counted, sentAt);
    return { day, received: received + arriving };
}
