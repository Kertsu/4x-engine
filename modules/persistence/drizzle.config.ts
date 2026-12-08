import { defineConfig } from "drizzle-kit";
export default defineConfig({
    dialect: "postgresql",
    schema: "./dist/schema.js",
    out: "./drizzle",
    // 20261208130501_create_colonies.sql: sortable, and readable without opening the file.
    migrations: { prefix: "timestamp" },
});
