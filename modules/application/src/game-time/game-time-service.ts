import { gamePeriodAt, type Clock, type ContentPack, type GamePeriodKind } from "@4x-engine/core";

import type { GameTimeView } from "./game-time-view.js";

/** Responsible for telling clients the engine's time and when the current periods end. */
export class GameTimeService {
    constructor(
        private readonly pack: ContentPack,
        private readonly clock: Clock
    ) {}

    getTime(): GameTimeView {
        const now = this.clock.now();
        const endOf = (kind: GamePeriodKind) =>
            gamePeriodAt(kind, this.pack.time, now).endsAt.toISOString();

        return {
            asOf: now.toISOString(),
            dayEndsAt: endOf("daily"),
            weekEndsAt: endOf("weekly"),
            monthEndsAt: endOf("monthly"),
        };
    }
}
