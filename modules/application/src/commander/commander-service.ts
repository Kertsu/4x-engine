import { addCommanderStar, synthesizeCommander, type ContentPack } from "@4x-engine/core";

import type { BaseCommandRunner } from "../base/base-commands.js";
import type { BaseView } from "../base/base-view.js";

/** What a player does with the commanders of a base. */
export class CommanderService {
    constructor(
        private readonly pack: ContentPack,
        private readonly commands: BaseCommandRunner
    ) {}

    /** Throws `NOT_FOUND` for an unowned base and the errors from synthesizeCommander. */
    synthesize(accountId: string, baseId: string, commanderId: string): Promise<BaseView> {
        return this.commands.run(accountId, baseId, (settled, now) =>
            synthesizeCommander(this.pack, settled, commanderId, now)
        );
    }

    /** Throws `NOT_FOUND` for an unowned base and the errors from addCommanderStar. */
    addStar(
        accountId: string,
        baseId: string,
        commanderId: string,
        star: number
    ): Promise<BaseView> {
        return this.commands.run(accountId, baseId, (settled, now) =>
            addCommanderStar(this.pack, settled, { commanderId, star }, now)
        );
    }
}
