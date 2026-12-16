import { buildApi, DEFAULT_PRUNE_MARGIN_MS, DevAuthenticator } from "@4x-engine/api";
import { createServices } from "@4x-engine/application";
import type { ReceiptProvider } from "@4x-engine/core";
import {
    connect,
    DEFAULT_DATABASE_LIMITS,
    PgUnitOfWork,
    runMigrations,
} from "@4x-engine/persistence";
import type { FastifyInstance } from "fastify";

import { systemClock } from "./clock/system-clock.js";
import type { AppConfig } from "./config/app-config.js";
import { loadContentPack } from "./content/content-pack-loader.js";
import { schedulePruning } from "./maintenance/prune-scheduler.js";
import { FakeReceiptProvider } from "./receipt/fake-receipt-provider.js";
import { GooglePlayReceiptProvider } from "./receipt/google-play-receipt-provider.js";

export { systemClock } from "./clock/system-clock.js";
export type { AppConfig } from "./config/app-config.js";
export { loadContentPack } from "./content/content-pack-loader.js";

/**
 * Composition root: validates the pack, migrates the database and wires every layer.
 *
 * Throws `MIGRATION_SKIPPED` when the database missed a migration.
 */
export async function createApp(
    config: AppConfig,
    fakeReceipts = new FakeReceiptProvider()
): Promise<FastifyInstance> {
    const pack = loadContentPack(config.contentPackDir);
    const clock = config.clock ?? systemClock;
    const receiptProviders = new Map<string, ReceiptProvider>();
    if (config.receiptsFake) {
        receiptProviders.set("fake", fakeReceipts);
    }
    if (config.googlePlay) {
        receiptProviders.set(
            "google-play",
            new GooglePlayReceiptProvider(config.googlePlay, clock)
        );
    }

    const limits = { ...DEFAULT_DATABASE_LIMITS, ...config.databaseLimits };
    let app: FastifyInstance | undefined;
    const { db, close } = connect(config.databaseUrl, {
        poolSize: config.databasePoolSize,
        connectionMs: limits.connectionMs,
        // Only the message: the error also carries the whole client.
        onIdleConnectionLost: ({ message }) =>
            app?.log.warn({ reason: message }, "lost an idle database connection"),
    });
    try {
        await runMigrations(db);
    } catch (error) {
        await close();
        throw error;
    }

    const services = createServices({
        pack,
        clock,
        unitOfWork: new PgUnitOfWork(db, limits),
        authenticator: new DevAuthenticator(config.authSecret),
        receiptProviders,
    });
    const pruneMarginMs = config.pruneMarginMs ?? DEFAULT_PRUNE_MARGIN_MS;

    app = buildApi(services, {
        logger: config.logger,
        maintenanceToken: config.maintenanceToken,
        pruneMarginMs,
        adminToken: config.adminToken,
    });

    if (config.pruneIntervalMs) {
        schedulePruning(app, services.maintenance, config.pruneIntervalMs, pruneMarginMs);
    }
    app.addHook("onClose", close);

    return app;
}
