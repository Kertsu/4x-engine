import { createServices, DomainEventBus, type EventFreezeService } from "@4x-engine/application";
import type { Clock, ContentPack, UnitOfWork } from "@4x-engine/core";

import { cryptoRandom } from "../src/app.js";
import { unbootedPack } from "./content-packs.js";
import { TEST_AUTH } from "./test-app.js";

/**
 * What freezes event rankings on a server, for a test that drives it by hand. Servers that tests
 * boot run no freeze loop (see AppConfig.eventFreezePollMs), so nothing freezes behind a test's back.
 */
export function eventFreezer(
    pack: ContentPack,
    clock: Clock,
    unitOfWork: UnitOfWork
): EventFreezeService {
    return createServices({
        pack,
        packIdentity: unbootedPack,
        clock,
        random: cryptoRandom,
        unitOfWork,
        domainEvents: new DomainEventBus(() => {}),
        auth: TEST_AUTH,
    }).freezer;
}
