import { mapValues } from "es-toolkit";

import type { Colony } from "../colony/colony.js";
import { grantsAt } from "../colony/grants.js";
import { deductResources } from "../colony/inventory.js";
import { ContentErrors, type ContentPack, type GrantSource } from "../content/content-pack.js";
import { colonyCentre, travelSecondsAtRate } from "../map/tile.js";
import { roleEffectPercent } from "../role/role.js";
import { isEmpty, total, type Amounts } from "../shared/amounts.js";
import { PERCENT, percentOf } from "../shared/percent.js";
import { addSeconds, SECONDS_PER_HOUR } from "../shared/time.js";
import { TransferErrors } from "./transfer-errors.js";
import { isTransferInFlight, type Transfer } from "./transfer.js";

const MIN_TRANSFER_SPEED_PERCENT = 1;

type TransferOrder = {
    id: string;
    receiver: Pick<Colony, "id" | "position">;
    allied: boolean;
    transfers: readonly Transfer[];
    extraGrants?: GrantSource[];
};

/**
 * Dispatches from a sender settled to `now`. The caller supplies current alliance membership
 * (`allied`) and all outgoing shipments. The receiver's state is not read or changed.
 * Throws `CANNOT_TRANSFER_TO_SELF`, `TRANSFERS_NOT_ALLOWED` at zero slots, `NOT_SAME_ALLIANCE`,
 * `TOO_MANY_TRANSFERS` at the slot limit, `INVALID_TRANSFER_RESOURCES` for an empty or invalid
 * load, `RESOURCE_NOT_TRANSFERABLE` for an unknown or premium resource, `TRANSFER_TOO_LARGE`
 * above the load cap, `INSUFFICIENT_RESOURCES` if the sender cannot pay, or `INVALID_CONTENT_PACK`
 * if runtime grants enable transfers without a base speed.
 */
export function startTransfer(
    pack: ContentPack,
    sender: Colony,
    { id, receiver, allied, transfers, extraGrants }: TransferOrder,
    sent: Amounts,
    now: Date
): { colony: Colony; transfer: Transfer } {
    if (sender.id === receiver.id) {
        throw TransferErrors.CANNOT_TRANSFER_TO_SELF();
    }
    const grants = grantsAt(pack, sender, now, extraGrants);
    if (grants.transfers === 0) {
        throw TransferErrors.TRANSFERS_NOT_ALLOWED();
    }
    if (!allied) {
        throw TransferErrors.NOT_SAME_ALLIANCE();
    }
    const inFlight = transfers.filter(
        (transfer) => transfer.fromColonyId === sender.id && isTransferInFlight(transfer, now)
    ).length;
    if (inFlight >= grants.transfers) {
        throw TransferErrors.TOO_MANY_TRANSFERS();
    }

    requireTransferableResources(pack, sent);
    if (grants.transferLoad !== null && total(sent) > grants.transferLoad) {
        throw TransferErrors.TRANSFER_TOO_LARGE();
    }

    const resources = deductResources(sender.resources, sent);
    const tax = Math.min(
        PERCENT,
        Math.max(0, pack.colony.transferTaxPercent + roleEffectPercent(pack, sender, "transferTax"))
    );
    const delivered = cargoAfterTax(sent, tax);

    const baseSpeed = pack.colony.transferSpeed;
    if (baseSpeed === undefined) {
        throw ContentErrors.INVALID_CONTENT_PACK("a positive speed is required to send transfers");
    }
    const speed = percentOf(
        baseSpeed,
        Math.max(
            MIN_TRANSFER_SPEED_PERCENT,
            PERCENT + roleEffectPercent(pack, sender, "transferSpeed")
        )
    );
    const travel = travelSecondsAtRate(
        colonyCentre(pack, sender.position),
        colonyCentre(pack, receiver.position),
        SECONDS_PER_HOUR / speed
    );

    return {
        colony: { ...sender, resources },
        transfer: {
            id,
            fromColonyId: sender.id,
            toColonyId: receiver.id,
            sent: { ...sent },
            delivered,
            sentAt: now,
            arrivesAt: addSeconds(now, travel),
        },
    };
}

/** Integer division floors the tax without rounding large cargo amounts first. */
function cargoAfterTax(sent: Amounts, taxPercent: number): Amounts {
    const [decimal, exponent = "0"] = taxPercent.toString().split("e");
    const [whole, fraction = ""] = decimal.split(".");
    const numerator = BigInt(whole + fraction);
    const denominator = BigInt(PERCENT) * 10n ** BigInt(fraction.length - Number(exponent));

    return mapValues(sent, (amount) => amount - Number((BigInt(amount) * numerator) / denominator));
}

function requireTransferableResources(pack: ContentPack, sent: Amounts): void {
    if (isEmpty(sent)) {
        throw TransferErrors.INVALID_TRANSFER_RESOURCES();
    }
    for (const [resourceId, amount] of Object.entries(sent)) {
        if (!Number.isSafeInteger(amount) || amount <= 0) {
            throw TransferErrors.INVALID_TRANSFER_RESOURCES(`invalid amount of ${resourceId}`);
        }
        if (!pack.resources.some((resource) => resource.id === resourceId && !resource.premium)) {
            throw TransferErrors.RESOURCE_NOT_TRANSFERABLE(resourceId);
        }
    }
}
