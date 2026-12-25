import { mapValues } from "es-toolkit";

import type { Base } from "../base/base.js";
import { baseEffectPercent, baseTravelSpeed, scaledByEffect } from "../base/effects.js";
import { grantsAt } from "../base/grants.js";
import { deductResources } from "../base/inventory.js";
import { ContentErrors, type ContentPack, type GrantSource } from "../content/content-pack.js";
import { requireSameMap } from "../map/same-map.js";
import { baseCentre, travelSecondsAtRate } from "../map/tile.js";
import { isEmpty, total, type Amounts } from "../shared/amounts.js";
import { floorPercentOf, PERCENT } from "../shared/percent.js";
import { addSeconds, latestDate, SECONDS_PER_HOUR } from "../shared/time.js";
import { TransferErrors } from "./transfer-errors.js";
import type { TransferIntake } from "./transfer-intake.js";
import { isTransferInFlight, type Transfer } from "./transfer.js";

type TransferOrder = {
    id: string;
    /** `intake` is what it has received so far, as last counted; none if it is left out. */
    receiver: Pick<Base, "id" | "mapWorldId" | "position"> & { intake?: TransferIntake | null };
    allied: boolean;
    transfers: ReadonlyArray<Transfer>;
    extraGrants?: Array<GrantSource>;
};

/**
 * Dispatches from a sender settled to `now`. The caller supplies current alliance membership
 * (`allied`) and all outgoing shipments. The receiver's state is not read or changed:
 * whether it may receive this much is countIntake's to say, which the caller asks after this. When
 * a server whose clock is ahead has counted for the receiver's next game day already, the shipment
 * starts with that day, so that it is sent on the day it counts for.
 * Throws `CANNOT_TRANSFER_TO_SELF`, `DIFFERENT_MAP` for a receiver on another world's map,
 * `TRANSFERS_NOT_ALLOWED` at zero slots, `NOT_SAME_ALLIANCE`,
 * `TOO_MANY_TRANSFERS` at the slot limit, `INVALID_TRANSFER_RESOURCES` for an empty or invalid
 * load, `RESOURCE_NOT_TRANSFERABLE` for an unknown or premium resource, `TRANSFER_TOO_LARGE`
 * above the load cap (the `transferLoad` grant scaled by the sender's `transferLoad` effects),
 * `INSUFFICIENT_RESOURCES` if the sender cannot pay, or `INVALID_CONTENT_PACK` if runtime grants
 * enable transfers without a default speed.
 */
export function startTransfer(
    pack: ContentPack,
    sender: Base,
    { id, receiver, allied, transfers, extraGrants }: TransferOrder,
    sent: Amounts,
    now: Date
): { base: Base; transfer: Transfer } {
    if (sender.id === receiver.id) {
        throw TransferErrors.CANNOT_TRANSFER_TO_SELF();
    }
    requireSameMap(sender, receiver);
    const grants = grantsAt(pack, sender, now, extraGrants);
    if (grants.transfers === 0) {
        throw TransferErrors.TRANSFERS_NOT_ALLOWED();
    }
    if (!allied) {
        throw TransferErrors.NOT_SAME_ALLIANCE();
    }
    const inFlight = transfers.filter(
        (transfer) => transfer.fromBaseId === sender.id && isTransferInFlight(transfer, now)
    ).length;
    if (inFlight >= grants.transfers) {
        throw TransferErrors.TOO_MANY_TRANSFERS();
    }

    requireTransferableResources(pack, sent);
    // No source setting `transferLoad` leaves it uncapped, which no effect changes.
    const loadCap =
        grants.transferLoad === null
            ? null
            : scaledByEffect(pack, sender, "transferLoad", grants.transferLoad);
    if (loadCap !== null && total(sent) > loadCap) {
        throw TransferErrors.TRANSFER_TOO_LARGE();
    }

    const resources = deductResources(sender.resources, sent);
    const tax = Math.min(
        PERCENT,
        Math.max(0, pack.base.transferTaxPercent + baseEffectPercent(pack, sender, "transferTax"))
    );
    const delivered = cargoAfterTax(sent, tax);

    const defaultSpeed = pack.base.transferSpeed;
    if (defaultSpeed === undefined) {
        throw ContentErrors.INVALID_CONTENT_PACK("a positive speed is required to send transfers");
    }
    const speed = baseTravelSpeed(pack, sender, "transferSpeed", defaultSpeed);
    const sentAt = latestDate(now, receiver.intake?.day ?? now);
    const travel = travelSecondsAtRate(
        baseCentre(pack, sender.position),
        baseCentre(pack, receiver.position),
        SECONDS_PER_HOUR / speed
    );

    return {
        base: { ...sender, resources },
        transfer: {
            id,
            fromBaseId: sender.id,
            toBaseId: receiver.id,
            sent: { ...sent },
            delivered,
            sentAt,
            arrivesAt: addSeconds(sentAt, travel),
        },
    };
}

/** The tax is floored exactly, without rounding large cargo amounts first (see floorPercentOf). */
function cargoAfterTax(sent: Amounts, taxPercent: number): Amounts {
    return mapValues(sent, (amount) => amount - floorPercentOf(amount, taxPercent));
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
