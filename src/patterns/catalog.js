// Reusable Minecraft Building & Survival Pattern Catalog
// Inspired by moeru-ai/airi `patterns/catalog.ts` & mineflayer-builder blueprints.
// Turns multi-turn repetitive block placements into single deterministic coordinate batches.

/** Generate coordinates for a rectangular perimeter wall with optional doorway & window cutouts. */
export function generateWallBox({ x1, z1, x2, z2, yBase, height = 3, doorSide = 'south', windowYOffset = 1 }) {
    const minX = Math.min(x1, x2);
    const maxX = Math.max(x1, x2);
    const minZ = Math.min(z1, z2);
    const maxZ = Math.max(z1, z2);
    const midX = Math.floor((minX + maxX) / 2);
    const midZ = Math.floor((minZ + maxZ) / 2);
    const blocks = [];

    for (let dy = 0; dy < height; dy++) {
        const y = yBase + dy;
        for (let x = minX; x <= maxX; x++) {
            for (let z = minZ; z <= maxZ; z++) {
                const onPerimeter = x === minX || x === maxX || z === minZ || z === maxZ;
                if (!onPerimeter) continue;
                const isCorner = (x === minX || x === maxX) && (z === minZ || z === maxZ);
                if (isCorner) {
                    blocks.push({ x, y, z, role: 'pillar' });
                    continue;
                }
                const isDoor = dy <= 1 && (
                    (doorSide === 'south' && z === maxZ && (x === midX || x === midX + 1)) ||
                    (doorSide === 'north' && z === minZ && (x === midX || x === midX + 1))
                );
                if (isDoor) continue;
                const isWindow = dy === windowYOffset && (
                    ((z === minZ || z === maxZ) && Math.abs(x - midX) === 2) ||
                    ((x === minX || x === maxX) && Math.abs(z - midZ) <= 1)
                );
                if (isWindow) {
                    blocks.push({ x, y, z, role: 'window' });
                } else {
                    blocks.push({ x, y, z, role: 'wall' });
                }
            }
        }
    }
    return blocks;
}

/** Generate stepped gable/pyramid roof layers over a rectangular footprint. */
export function generateSteppedRoof({ x1, z1, x2, z2, yStart, maxLayers = 4 }) {
    let minX = Math.min(x1, x2);
    let maxX = Math.max(x1, x2);
    let minZ = Math.min(z1, z2);
    let maxZ = Math.max(z1, z2);
    const layers = [];
    for (let layer = 0; layer < maxLayers && minX <= maxX && minZ <= maxZ; layer++) {
        layers.push({ y: yStart + layer, x1: minX, z1: minZ, x2: maxX, z2: maxZ });
        minX++; maxX--; minZ++; maxZ--;
    }
    return layers;
}

/** Generate an anti-mob torch grid with configurable spacing (default 6 blocks). */
export function generateTorchGrid({ x1, z1, x2, z2, y, spacing = 6 }) {
    const minX = Math.min(x1, x2);
    const maxX = Math.max(x1, x2);
    const minZ = Math.min(z1, z2);
    const maxZ = Math.max(z1, z2);
    const points = [];
    for (let x = minX; x <= maxX; x += spacing) {
        for (let z = minZ; z <= maxZ; z += spacing) {
            points.push({ x, y, z });
        }
    }
    return points;
}
