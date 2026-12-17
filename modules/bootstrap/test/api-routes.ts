import type { FastifyInstance } from "fastify";

/** "POST /bases/:baseId/training" for each route the server really has. */
export async function routesOf(app: FastifyInstance): Promise<Array<string>> {
    await app.ready();
    const parents: Array<string> = [];

    return app
        .printRoutes({ commonPrefix: false })
        .split("\n")
        .filter((line) => line !== "")
        .flatMap((line) => {
            // Each level of the tree is indented by four characters.
            const [, indent, path, methods] = /^([│├└─\s]*)(\S+) \((.+)\)$/.exec(line)!;
            const level = indent.length / 4;
            const url = `${parents[level - 1] ?? ""}${path}`;
            parents[level] = url;

            return methods.split(", ").map((method) => `${method} ${url}`);
        });
}
