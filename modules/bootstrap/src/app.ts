import { buildApi, DEFAULT_PRUNE_MARGIN_MS, DevAuthenticator } from "@4x-engine/api";
import { createServices } from "@4x-engine/application";
import { connect, PgUnitOfWork, runMigrations } from "@4x-engine/persistence";
import type { FastifyInstance } from "fastify";

import { systemClock } from "./clock/system-clock.js";
import type { AppConfig } from "./config/app-config.js";
import { loadContentPack } from "./content/content-pack-loader.js";
import { schedulePruning } from "./maintenance/prune-scheduler.js";
import { FakeReceiptProvider } from "./receipt/fake-receipt-provider.js";

export { systemClock } from "./clock/system-clock.js";
export type { AppConfig } from "./config/app-config.js";
export { loadContentPack } from "./content/content-pack-loader.js";

/** Composition root: validates the pack, migrates the database and wires every layer. */
export async function createApp(config: AppConfig): Promise<FastifyInstance> {
    const pack = loadContentPack(config.contentPackDir);
    const { db, close } = connect(config.databaseUrl);
    await runMigrations(db);

    const services = createServices({
        pack,
        clock: config.clock ?? systemClock,
        unitOfWork: new PgUnitOfWork(db),
        authenticator: new DevAuthenticator(config.authSecret),
        receiptProviders: config.receiptsFake
            ? new Map([["fake", new FakeReceiptProvider()]])
            : undefined,
    });
    const pruneMarginMs = config.pruneMarginMs ?? DEFAULT_PRUNE_MARGIN_MS;

    const app = buildApi(services, {
        logger: config.logger,
        maintenanceToken: config.maintenanceToken,
        pruneMarginMs,
        adminToken: config.adminToken,
    });

    if (config.pruneIntervalMs) {
        schedulePruning(
            app,
            services.maintenance,
            services.events,
            config.pruneIntervalMs,
            pruneMarginMs
        );
    }
    app.addHook("onClose", close);

    return app;
}
