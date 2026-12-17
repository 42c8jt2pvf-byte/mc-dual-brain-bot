// Typed skill layer. The planner may only propose these skills; the runtime
// validates arguments, executes the body tool, and verifies the world changed.
//
// The implementations live in ./skills/<family>.mjs. Each family wraps the
// existing mineflayer plugins on the body (pathfinder, collectblock, tool,
// armor-manager, pvp, auto-eat) and adds Minecraft rules plus verifiable
// post-conditions. This file only aggregates them so the planner/runtime keeps
// one stable catalog and one stable import surface.

import { mergeSkillGroups } from './skills/_core.mjs';
import { miscSkills } from './skills/misc.mjs';
import { buildSkills } from './skills/build.mjs';
import { miningSkills } from './skills/mining.mjs';
import { toolSkills } from './skills/tools.mjs';
import { movementSkills } from './skills/movement.mjs';
import { combatSkills } from './skills/combat.mjs';
import { farmingSkills } from './skills/farming.mjs';
import { storageSkills } from './skills/storage.mjs';
import { craftingSkills } from './skills/crafting.mjs';
import { pluginSkills } from './skills/plugins.mjs';
import { gathering2Skills } from './skills/gathering2.mjs';
import { husbandrySkills } from './skills/husbandry.mjs';
import { processingSkills } from './skills/processing.mjs';
import { combat2Skills } from './skills/combat2.mjs';
import { building2Skills } from './skills/building2.mjs';
import { redstone2Skills } from './skills/redstone2.mjs';
import { logisticsSkills } from './skills/logistics.mjs';
import { survival2Skills } from './skills/survival2.mjs';

export {
    validateSchema, inventoryCount, itemCountTotal, pos, distance,
    hostiles, nearestHostile, freeSlots, inventoryDelta, notFailed,
} from './skills/_core.mjs';

export const SKILLS = mergeSkillGroups(
    miscSkills,
    buildSkills,
    miningSkills,
    toolSkills,
    movementSkills,
    combatSkills,
    farmingSkills,
    storageSkills,
    craftingSkills,
    pluginSkills,
    gathering2Skills,
    husbandrySkills,
    processingSkills,
    combat2Skills,
    building2Skills,
    redstone2Skills,
    logisticsSkills,
    survival2Skills,
);

export function skillByName(name) {
    return SKILLS[name] || null;
}

export function plannerCatalog() {
    const lines = ['可用技能（只能选这些，参数必须符合）：'];
    for (const [name, s] of Object.entries(SKILLS)) {
        const args = Object.entries(s.schema.properties || {})
            .map(([k, v]) => `${k}:${v.type}${s.schema.required?.includes(k) ? '' : '?'}`)
            .join(', ');
        lines.push(`- ${name}(${args}) — ${s.description}`);
    }
    return lines.join('\n');
}

export function planToolSchema() {
    return {
        type: 'function',
        function: {
            name: 'submit_plan',
            description: '提交下一步可执行计划。每一步必须是可用技能；运行时会真实执行并校验结果。',
            parameters: {
                type: 'object',
                properties: {
                    steps: {
                        type: 'array',
                        minItems: 0,
                        maxItems: 5,
                        items: {
                            type: 'object',
                            properties: {
                                skill: { type: 'string', enum: Object.keys(SKILLS) },
                                args: { type: 'object' },
                                expect: { type: 'string', description: '这一步行之有效的简短中文验收描述' },
                            },
                            required: ['skill', 'args'],
                        },
                    },
                    done: { type: 'boolean', description: '整个目标是否已经完成' },
                    summary: { type: 'string', description: '给玩家的 1 句简短说明' },
                },
                required: ['steps'],
            },
        },
    };
}
