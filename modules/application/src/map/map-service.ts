import {
    alliesAt,
    anchorsOverlapping,
    areaOf,
    clampViewport,
    isInViewport,
    isShielded,
    levelOf,
    replayNode,
    replaySpawn,
    requireValidViewport,
    requireViewportArea,
    shieldSourcesOf,
    wholeMap,
    type Clock,
    type ContentPack,
    type NarrowedPack,
    type UnitOfWork,
    type Viewport,
} from "@4x-engine/core";

import { settleSourcesOf } from "../base/base-settlement.js";
import { toProfileView } from "../profile/profile-view.js";
import { getWorld } from "../world/get-world.js";
import { launchedArrivals } from "./launched-arrivals.js";
import type { MapInfoView, MapView, NodeView, SpawnView } from "./map-view.js";

/**
 * A map with room for more bases than this is a heavy read. 50 players who read one of this many at
 * once make a save take about 0.5 seconds, and with twice as many 0.8.
 */
const MAX_LIGHT_BASES = 500;

/**
 * Responsible for each world's map. Read-only: each spawn's and node's state on that map is
 * replayed on read from that map's arrivals alone, and only from the arrivals at the spawns and
 * nodes asked for: nothing at another spawn or node changes one's state.
 */
export class MapService {
    private readonly shields: NarrowedPack;

    constructor(
        private readonly pack: ContentPack,
        private readonly clock: Clock,
        private readonly unitOfWork: UnitOfWork,
        private readonly heavyReads: UnitOfWork
    ) {
        this.shields = shieldSourcesOf(pack);
    }

    /**
     * The static facts of the map of `worldId`, the same for every world: its size, its bases'
     * size, travel time per tile and the pack's cap on one request, if it sets one.
     *
     * Throws `UNKNOWN_WORLD` for a world that doesn't exist.
     */
    getInfo(worldId: string): Promise<MapInfoView> {
        return this.unitOfWork.run(async (repositories) => {
            await getWorld(repositories, worldId);
            const { width, height, baseSize, secondsPerTile, maxViewportArea } = this.pack.map;

            return {
                worldId,
                width,
                height,
                baseSize,
                secondsPerTile,
                maxViewportArea,
            };
        });
    }

    /**
     * The map of `worldId` as any signed-in player sees it, whether it has a base there or not:
     * all of it, or with `viewport` only the bases, spawns and nodes inside that rectangle once it
     * is clamped to the map. A base is inside when any tile of its footprint is.
     *
     * Throws `INVALID_VIEWPORT` for a viewport that isn't whole numbers from 0 (`x`, `y`) and from 1
     * (`width`, `height`), `VIEWPORT_TOO_LARGE` when the clamped rectangle, or the whole map
     * without one, covers more tiles than the pack's `maxViewportArea`, and `UNKNOWN_WORLD` for a
     * world that doesn't exist.
     */
    getMap(worldId: string, viewport?: Viewport): Promise<MapView> {
        if (viewport) {
            requireValidViewport(viewport);
        }
        const area = viewport ? clampViewport(this.pack.map, viewport) : wholeMap(this.pack.map);
        requireViewportArea(this.pack.map, area);
        const room = areaOf(area) / this.pack.map.baseSize ** 2;
        const reads = room > MAX_LIGHT_BASES ? this.heavyReads : this.unitOfWork;

        return reads.run(async (repositories) => {
            await getWorld(repositories, worldId);
            const now = this.clock.now();
            const { width, height, baseSize } = this.pack.map;
            const spawns = this.pack.map.spawns.filter((spawn) => isInViewport(spawn, area));
            const nodes = this.pack.map.nodes.filter((node) => isInViewport(node, area));
            const allSpawnArrivals = viewport
                ? await repositories.spawns.arrivals(
                      now,
                      spawns.map((spawn) => ({ worldId, spawnId: spawn.id }))
                  )
                : await repositories.spawns.worldArrivals(worldId, now);
            const nodeArrivals = viewport
                ? await repositories.nodes.arrivals(
                      now,
                      nodes.map((node) => ({ worldId, nodeId: node.id }))
                  )
                : await repositories.nodes.worldArrivals(worldId, now);
            const sources = settleSourcesOf(repositories);
            const allied = await alliesAt(sources, nodeArrivals);
            const { arrivals: spawnArrivals, rallies } = await launchedArrivals(
                repositories,
                allSpawnArrivals
            );
            const anchors = viewport ? anchorsOverlapping(this.pack.map, area) : undefined;
            const bases =
                anchors === null
                    ? []
                    : await repositories.bases.mapBases(worldId, this.shields.parts, anchors);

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
                bases: bases.map((base) => ({
                    id: base.id,
                    homeWorldId: base.homeWorldId,
                    x: base.x,
                    y: base.y,
                    profile: toProfileView(this.pack, base, base.allianceTag),
                    shielded: isShielded(this.shields.pack, base.grantState, now),
                })),
                spawns: spawnViews,
                nodes: nodeViews,
            };
        });
    }
}
