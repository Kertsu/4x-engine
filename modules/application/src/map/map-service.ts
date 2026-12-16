import {
    alliesAt,
    levelOf,
    rallyReplaysFor,
    replayNode,
    replaySpawn,
    WorldErrors,
    type Clock,
    type ContentPack,
    type UnitOfWork,
} from "@4x-engine/core";

import { settleSourcesOf } from "../base/base-settlement.js";
import { toProfileView } from "../profile/profile-view.js";
import type { MapView, NodeView, SpawnView } from "./map-view.js";

/**
 * Responsible for each world's map. Read-only: each spawn's and node's state on that map is
 * replayed on read from that map's arrivals alone.
 */
export class MapService {
    constructor(
        private readonly pack: ContentPack,
        private readonly clock: Clock,
        private readonly unitOfWork: UnitOfWork
    ) {}

    /**
     * The map of `worldId` as any signed-in player sees it, whether it has a base there or not.
     * Throws `UNKNOWN_WORLD` for a world that doesn't exist.
     */
    getMap(worldId: string): Promise<MapView> {
        return this.unitOfWork.run(async (repositories) => {
            if (!(await repositories.worlds.findById(worldId))) {
                throw WorldErrors.UNKNOWN_WORLD("world not found");
            }
            const now = this.clock.now();
            const spawnArrivals = await repositories.spawns.worldArrivals(worldId, now);
            const nodeArrivals = await repositories.nodes.worldArrivals(worldId, now);
            const sources = settleSourcesOf(repositories);
            const allied = await alliesAt(sources, nodeArrivals);
            const rallies = await rallyReplaysFor(sources, spawnArrivals);
            const { width, height, baseSize, spawns, nodes } = this.pack.map;

            const spawnViews = spawns.map((spawn): SpawnView => {
                const point = { worldId, spawnId: spawn.id };
                const state = replaySpawn(this.pack, point, spawnArrivals, now, rallies);

                return {
                    id: spawn.id,
                    encounterId: spawn.encounterId,
                    level: spawn.level,
                    ...(levelOf(this.pack, spawn)?.rallyOnly && { rallyOnly: true }),
                    x: spawn.x,
                    y: spawn.y,
                    up: state.up,
                    respawnsAt: state.respawnsAt?.toISOString() ?? null,
                };
            });

            const nodeViews = nodes.map((node): NodeView => {
                const point = { worldId, nodeId: node.id };
                const state = replayNode(this.pack, point, nodeArrivals, now, allied);

                return {
                    id: node.id,
                    resource: node.resource,
                    x: node.x,
                    y: node.y,
                    left: state.left,
                    occupiedBy: state.occupant?.baseId ?? null,
                    respawnsAt: state.respawnsAt?.toISOString() ?? null,
                };
            });

            return {
                worldId,
                asOf: now.toISOString(),
                width,
                height,
                baseSize,
                bases: (await repositories.bases.mapBases(worldId)).map(
                    ({ id, homeWorldId, x, y, profile, allianceTag }) => ({
                        id,
                        homeWorldId,
                        x,
                        y,
                        profile: toProfileView(this.pack, { id, profile }, allianceTag),
                    })
                ),
                spawns: spawnViews,
                nodes: nodeViews,
            };
        });
    }
}
