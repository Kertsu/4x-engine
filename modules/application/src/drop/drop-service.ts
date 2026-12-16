import { shownChances, type ContentPack } from "@4x-engine/core";

import type { DropView } from "./drop-view.js";

/** Responsible for showing players the chances of drop tables. */
export class DropService {
    constructor(private readonly pack: ContentPack) {}

    /**
     * The chances of a table, from the weights it is rolled with. Throws `UNKNOWN_DROP` for a table
     * the pack doesn't have, and `ODDS_HIDDEN` for one that hides its chances.
     */
    getChances(dropId: string): DropView {
        return { drop: dropId, entries: shownChances(this.pack, dropId) };
    }
}
