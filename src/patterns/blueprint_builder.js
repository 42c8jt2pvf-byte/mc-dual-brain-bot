// Lazy-loaded Survival Blueprint Builder (inspired by mineflayer-builder & airi patterns).
// Compiles high-level architectural blueprints into deterministic ordered block steps.

import { generateWallBox, generateSteppedRoof, generateTorchGrid } from './catalog.js';

export const BLUEPRINTS = ['cozy_cabin', 'watchtower', 'wheat_farm', 'bridge', 'torch_perimeter'];

export function compileBlueprint(name, origin = { x: 0, y: 64, z: 0 }, opts = {}) {
    const ox = Math.round(origin.x ?? 0);
    const oy = Math.round(origin.y ?? 64);
    const oz = Math.round(origin.z ?? 0);

    if (name === 'cozy_cabin') {
        const w = opts.width ?? 9;
        const d = opts.depth ?? 9;
        const h = opts.height ?? 3;
        const walls = generateWallBox({ x1: ox, z1: oz, x2: ox + w - 1, z2: oz + d - 1, yBase: oy, height: h });
        const roof = generateSteppedRoof({ x1: ox, z1: oz, x2: ox + w - 1, z2: oz + d - 1, yStart: oy + h, maxLayers: 4 });
        const torches = generateTorchGrid({ x1: ox + 1, z1: oz + 1, x2: ox + w - 2, z2: oz + d - 2, y: oy + 1, spacing: 6 });
        return {
            name,
            materials: { oak_planks: walls.length + roof.length * 16, oak_log: h * 4, glass_pane: walls.filter(b => b.role === 'window').length, torch: torches.length, oak_door: 2 },
            stages: [
                { stage: 'foundation', fill: { x1: ox, y1: oy - 1, z1: oz, x2: ox + w - 1, y2: oy - 1, z2: oz + d - 1, block: 'oak_planks' } },
                { stage: 'walls_and_pillars', blocks: walls },
                { stage: 'stepped_roof', layers: roof },
                { stage: 'lighting', torches },
            ],
        };
    }

    if (name === 'watchtower') {
        const walls = generateWallBox({ x1: ox, z1: oz, x2: ox + 4, z2: oz + 4, yBase: oy, height: 8, windowYOffset: 5 });
        return {
            name,
            materials: { cobblestone: walls.length, oak_log: 32, torch: 4 },
            stages: [{ stage: 'tower_shaft', blocks: walls }],
        };
    }

    if (name === 'wheat_farm') {
        const torches = generateTorchGrid({ x1: ox, z1: oz, x2: ox + 8, z2: oz + 8, y: oy + 1, spacing: 4 });
        return {
            name,
            materials: { dirt: 80, water_bucket: 1, wheat_seeds: 80, torch: torches.length },
            stages: [
                { stage: 'farmland', fill: { x1: ox, y1: oy, z1: oz, x2: ox + 8, y2: oy, z2: oz + 8, block: 'farmland' }, waterCenter: { x: ox + 4, y: oy, z: oz + 4 } },
                { stage: 'lighting', torches },
            ],
        };
    }

    if (name === 'bridge') {
        const len = opts.length ?? 12;
        return {
            name,
            materials: { oak_planks: len * 3, oak_fence: len * 2 },
            stages: [
                { stage: 'deck', fill: { x1: ox, y1: oy, z1: oz, x2: ox + len - 1, y2: oy, z2: oz + 2, block: 'oak_planks' } },
            ],
        };
    }

    if (name === 'torch_perimeter') {
        const r = opts.radius ?? 12;
        const torches = generateTorchGrid({ x1: ox - r, z1: oz - r, x2: ox + r, z2: oz + r, y: oy, spacing: 6 });
        return { name, materials: { torch: torches.length }, stages: [{ stage: 'torches', torches }] };
    }

    throw new Error(`Unknown blueprint: ${name}. Available: ${BLUEPRINTS.join(', ')}`);
}
