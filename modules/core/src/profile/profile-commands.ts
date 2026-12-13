import type { Colony } from "../colony/colony.js";
import { grantsAt } from "../colony/grants.js";
import { deductItems, deductResources } from "../colony/inventory.js";
import type { ContentPack } from "../content/content-pack.js";
import { recordColonyFact } from "../fact/record-fact.js";
import { fileReport } from "../report/report.js";
import { settle } from "../settle/settle.js";
import { compareDates, MS_PER_SECOND } from "../shared/time.js";
import {
    defaultColonyName,
    isProfileTextAllowed,
    profileNameCandidate,
    requireCosmetic,
    type ProfileChanges,
} from "./colony-profile.js";
import { ProfileErrors } from "./profile-errors.js";

const NAME_CHARACTERS = /^[\p{L}\p{Nd} _-]+$/u;

function requireAllowedText(rules: ContentPack["profile"], text: string): void {
    if (!isProfileTextAllowed(rules, text)) {
        throw ProfileErrors.NAME_NOT_ALLOWED();
    }
}

/**
 * Updates cosmetics and motto for free; a changed trimmed name needs a grant, pays its cost and
 * records a rename fact. Throws `INVALID_NAME`, `NAME_NOT_ALLOWED`, `RENAME_NOT_ALLOWED`,
 * `RENAME_COOLDOWN`, `INSUFFICIENT_RESOURCES`, `INSUFFICIENT_ITEMS`, `MOTTO_NOT_ALLOWED`,
 * `INVALID_MOTTO`, `UNKNOWN_COSMETIC` or `COSMETIC_LOCKED` when the corresponding rule fails.
 */
export function updateColonyProfile(
    pack: ContentPack,
    colony: Colony,
    changes: ProfileChanges,
    now: Date
): Colony {
    const settled = settle(pack, colony, now);
    const profile = { ...settled.profile };
    const rules = pack.profile;
    if (changes.avatar !== undefined) {
        requireCosmetic(pack, profile, "avatar", changes.avatar);
        profile.avatar = changes.avatar;
    }
    if (changes.frame !== undefined) {
        if (changes.frame !== null) {
            requireCosmetic(pack, profile, "frame", changes.frame);
        }
        profile.frame = changes.frame;
    }
    if (changes.motto !== undefined) {
        if (changes.motto !== null) {
            if (rules.mottoMaxLength === undefined) {
                throw ProfileErrors.MOTTO_NOT_ALLOWED();
            }
            if (
                changes.motto.includes("\0") ||
                Array.from(changes.motto).length > rules.mottoMaxLength
            ) {
                throw ProfileErrors.INVALID_MOTTO();
            }
            requireAllowedText(rules, changes.motto);
        }
        profile.motto = changes.motto;
    }

    const name = changes.name?.trim();
    if (name === undefined || name === profile.name) {
        return { ...settled, profile };
    }
    const oldName = profile.name;
    if (!grantsAt(pack, settled, now).rename) {
        throw ProfileErrors.RENAME_NOT_ALLOWED();
    }
    const length = Array.from(name).length;
    if (
        length < rules.nameMinLength ||
        length > rules.nameMaxLength ||
        !NAME_CHARACTERS.test(name)
    ) {
        throw ProfileErrors.INVALID_NAME();
    }
    requireAllowedText(rules, name);
    if (
        profile.renamedAt &&
        compareDates(now, profile.renamedAt) < rules.renameCooldownSeconds * MS_PER_SECOND
    ) {
        throw ProfileErrors.RENAME_COOLDOWN();
    }

    const renamed = {
        ...settled,
        profile: { ...profile, name, renamedAt: now },
        resources: deductResources(settled.resources, rules.renameCost.resources),
        items: deductItems(settled.items, rules.renameCost.items),
    };
    return recordColonyFact(pack, renamed, {
        kind: "colony.renamed",
        occurredAt: now,
        attributes: { oldName, newName: name },
    });
}

/** Resets a settled colony's name and motto without a player rename, and files a report. */
export function resetColonyProfile(
    colony: Colony,
    now: Date,
    { reportId, attempt }: { reportId: string; attempt: number }
): Colony {
    const name = profileNameCandidate(defaultColonyName(colony.id), attempt);
    return {
        ...colony,
        profile: { ...colony.profile, name, motto: null },
        reports: fileReport(colony.reports, {
            id: reportId,
            type: "colony.profile.reset",
            at: now,
            payload: { name },
        }),
    };
}
