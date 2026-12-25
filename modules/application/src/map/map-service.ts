import {
    anchorsOverlapping,
    areaOf,
    clampViewport,
    isInViewport,
    isShielded,
    leftInNode,
    levelOf,
    nodeMapPoint,
    requireValidViewport,
    requireViewportArea,
    shieldSourcesOf,
    spawnMapPoint,
    wholeMap,
    type Clock,
    type ContentPack,
    type NarrowedPack,
    type UnitOfWork,
    type Viewport,
} from "@4x-engine/core";

import { toProfileView } from "../profile/profile-view.js";
import { getWorld } from "../world/get-world.js";
import type { MapInfoView, MapView, NodeView, SpawnView } from "./map-view.js";

/**
 * A map with room for more bases than this is a heavy read. 50 players who read one of this many at
 * once make a save take about 0.5 seconds, and with twice as many 0.8.
 */
const MAX_LIGHT_BASES = 500;

/**
 * Responsible for each world's map. Read-only: the state of each spawn and node is what the last
 * arrival or recall there saved, and a view waits for none that is overdue.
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
            const spawnPointId = (spawnId: string) => spawnMapPoint({ worldId, spawnId }).pointId;
            const nodePointId = (nodeId: string) => nodeMapPoint({ worldId, nodeId }).pointId;
            const changed = await repositories.mapPoints.findChanged(
                worldId,
                now,
                viewport && [
                    ...spawns.map(({ id }) => spawnPointId(id)),
                    ...nodes.map(({ id }) => nodePointId(id)),
                ]
            );
            const anchors = viewport ? anchorsOverlapping(this.pack.map, area) : undefined;
            const bases =
                anchors === null
                    ? []
                    : await repositories.bases.mapBases(worldId, this.shields.parts, anchors);

            const spawnViews = spawns.map((spawn): SpawnView => {
                const respawnsAt = changed.get(spawnPointId(spawn.id))?.backAt;

                return {
                    id: spawn.id,
                    encounterId: spawn.encounterId,
                    level: spawn.level,
                    ...(levelOf(this.pack, spawn)?.rallyOnly && { rallyOnly: true }),
                    x: spawn.x,
                    y: spawn.y,
                    up: !respawnsAt,
                    respawnsAt: respawnsAt?.toISOString() ?? null,
                };
            });

            const nodeViews = nodes.map((node): NodeView => {
                const state = changed.get(nodePointId(node.id)) ?? null;

                return {
                    id: node.id,
                    resource: node.resource,
                    x: node.x,
                    y: node.y,
                    left: leftInNode(node, state, now),
                    occupiedBy: state?.holderBaseId ?? null,
                    respawnsAt: state?.backAt?.toISOString() ?? null,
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
