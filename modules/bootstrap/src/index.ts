import { createApp } from "./app.js";

const env = (name: string, fallback?: string) => {
    const v = process.env[name] ?? fallback;
    if (v === undefined) {
        throw new Error(`missing env ${name}`);
    }
    return v;
};

const app = await createApp({
    databaseUrl: env("DATABASE_URL"),
    contentPackDir: env("CONTENT_PACK"),
    authSecret: env("AUTH_SECRET", "dev-secret"),
    logger: true,
});
await app.listen({ host: "0.0.0.0", port: Number(env("PORT", "3000")) });
