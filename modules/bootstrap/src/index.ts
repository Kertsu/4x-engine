import { createApp } from "./app.js";

const env = (name: string, fallback?: string) => {
    const v = process.env[name] ?? fallback;
    if (v === undefined) {
        throw new Error(`missing env ${name}`);
    }
    return v;
};

const minutes = (name: string) =>
    process.env[name] ? Number(process.env[name]) * 60_000 : undefined;

const app = await createApp({
    databaseUrl: env("DATABASE_URL"),
    contentPackDir: env("CONTENT_PACK"),
    authSecret: env("AUTH_SECRET", "dev-secret"),
    logger: true,
    maintenanceToken: process.env.MAINTENANCE_TOKEN || undefined,
    pruneIntervalMs: minutes("PRUNE_INTERVAL_MINUTES"),
    pruneMarginMs: process.env.PRUNE_MARGIN_HOURS
        ? Number(process.env.PRUNE_MARGIN_HOURS) * 3_600_000
        : undefined,
});
await app.listen({ host: "0.0.0.0", port: Number(env("PORT", "3000")) });
