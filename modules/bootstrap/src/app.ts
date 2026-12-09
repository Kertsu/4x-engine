import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { buildApi, DEFAULT_PRUNE_MARGIN_MS, DevAuthenticator } from "@4x-engine/api";
import { createServices } from "@4x-engine/application";
import { parseContentPack, type Clock, type ContentPack } from "@4x-engine/core";
import { connect, PgUnitOfWork, runMigrations } from "@4x-engine/persistence";
import type { FastifyInstance } from "fastify";

export function loadContentPack(dir: string): ContentPack {
    const read = (file: string) => JSON.parse(readFileSync(join(dir, file), "utf8"));
    const optional = (file: string) => (existsSync(join(dir, file)) ? read(file) : undefined);
    return parseContentPack({
        resources: read("resources.json"),
        buildings: read("buildings.json"),
        units: optional("units.json"),
        classDamage: optional("classDamage.json"),
        encounters: optional("encounters.json"),
        colony: optional("colony.json"),
        research: optional("research.json"),
        items: optional("items.json"),
        roles: optional("roles.json"),
        map: optional("map.json"),
    });
}

export const systemClock: Clock = { now: () => new Date() };

export type AppConfig = {
    databaseUrl: string;
    contentPackDir: string;
    authSecret: string;
    clock?: Clock;
    logger?: boolean;
    /** Enables `POST /maintenance/prune` with this bearer token. */
    maintenanceToken?: string;
    /** If set, the server prunes arrival rows itself this often. */
    pruneIntervalMs?: number;
    /** Kept this long past the point they are unneeded; default 24 h. */
    pruneMarginMs?: number;
};

/** Composition root: validates the pack, migrates the database and wires every layer. */
export async function createApp(cfg: AppConfig): Promise<FastifyInstance> {
    const pack = loadContentPack(cfg.contentPackDir);
    const { db, close } = connect(cfg.databaseUrl);
    await runMigrations(db);
    const services = createServices({
        pack,
        clock: cfg.clock ?? systemClock,
        unitOfWork: new PgUnitOfWork(db),
        authenticator: new DevAuthenticator(cfg.authSecret),
    });
    const pruneMarginMs = cfg.pruneMarginMs ?? DEFAULT_PRUNE_MARGIN_MS;
    const app = buildApi(services, {
        logger: cfg.logger,
        maintenanceToken: cfg.maintenanceToken,
        pruneMarginMs,
    });
    if (cfg.pruneIntervalMs) {
        // Housekeeping only: no result depends on it, so a missed or failed run just leaves rows
        // for the next one. unref() keeps the timer from holding the process open.
        const timer = setInterval(() => {
            services.maintenance
                .pruneArrivals(pruneMarginMs)
                .then((counts) => app.log.info({ counts }, "pruned arrival rows"))
                .catch((err: unknown) => app.log.error(err, "pruning failed"));
        }, cfg.pruneIntervalMs);
        timer.unref();
        app.addHook("onClose", async () => clearInterval(timer));
    }
    app.addHook("onClose", close);
    return app;
}
