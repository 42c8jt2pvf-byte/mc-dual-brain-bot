// 4-Level Automatic StuckDetector (inspired by Romeo-5/Minecraft-HRL-Agent & mineflayer-chatgpt).
// Tracks position progress & consecutive action failures and escalates recovery cleanly.

export class StuckDetector {
    constructor(options = {}) {
        this.minMoveDist = options.minMoveDist ?? 0.6;
        this.lastPos = null;
        this.stallCount = 0;
        this.stats = { checks: 0, l1: 0, l2: 0, l3: 0, l4: 0 };
    }

    reset() {
        this.stallCount = 0;
        this.lastPos = null;
    }

    /**
     * Record a movement/action tick and return recovery level:
     *   0 = moving fine
     *   1 = jump + strafe micro-unstuck
     *   2 = clear obstructing front/head block
     *   3 = digOut / pillar escape
     *   4 = abort current path & trigger LLM replan
     */
    observe(pos, actionFailed = false) {
        this.stats.checks++;
        if (!pos) return { level: 0, action: 'none' };

        if (this.lastPos) {
            const dx = (pos.x ?? 0) - (this.lastPos.x ?? 0);
            const dy = (pos.y ?? 0) - (this.lastPos.y ?? 0);
            const dz = (pos.z ?? 0) - (this.lastPos.z ?? 0);
            const dist = Math.hypot(dx, dy, dz);
            if (dist < this.minMoveDist || actionFailed) {
                this.stallCount++;
            } else {
                this.stallCount = 0;
            }
        } else if (actionFailed) {
            this.stallCount++;
        }
        this.lastPos = { x: pos.x, y: pos.y, z: pos.z };

        if (this.stallCount >= 8) { this.stats.l4++; return { level: 4, action: 'abort_and_replan' }; }
        if (this.stallCount >= 6) { this.stats.l3++; return { level: 3, action: 'dig_out_or_pillar' }; }
        if (this.stallCount >= 4) { this.stats.l2++; return { level: 2, action: 'clear_obstruction' }; }
        if (this.stallCount >= 2) { this.stats.l1++; return { level: 1, action: 'jump_strafe' }; }
        return { level: 0, action: 'none' };
    }
}
