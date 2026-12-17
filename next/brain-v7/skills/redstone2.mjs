// 红石与装饰动作技能：按钮、拉杆、红石粉、中继器、比较器、活塞、观察者、
// 音符盒、钟、信标、铁轨、发射器/投掷器、漏斗、简易红石时钟、红石灯。
//
// 方块动作只用 place_block / use_on_block（dig_block / equip_item 备而不用）；
// 展示框/盔甲架是实体，place_block 放不了，按协调方要求改走 vehicle 插件的
// bot.placeEntity。这里能证伪的是「物品真的从背包里减少」和「右键调用没有报错」；
// 不能证明朝向、红石连通性和方块状态，因为 getState 快照没有方块网格与 blockstate。
// 做不到的部分一律写进 reason，不假装已设置。

import {
    defineSkill, inventoryCount, inventoryDelta, notFailed, textOf,
} from './_core.mjs';

const XYZ = {
    x: { type: 'integer' }, y: { type: 'integer' }, z: { type: 'integer' },
};

const FACING = {
    type: 'string',
    enum: ['north', 'south', 'east', 'west'],
    description: '期望朝向；place_block 不能指定朝向，只作提示',
};

const SUPPORT_NOTE = '体层快照没有方块网格，目标格是否为空气、周围有没有可依附实体方块只能由 place_block 现场判断，悬空会直接报错';

const FACING_NOTE = '朝向由放置面决定，place_block 不能指定，实际朝向可能不对';

const GUI_NOTE = '装填需玩家：体层 chest_action 不支持发射器/投掷器界面，本技能只负责放方块';

const PRESS_RE = /按下|切换|敲响|敲|激活|右键交互/;

// Minecraft 音符盒 25 档音高（0..24）；24 对应 F#5。
const NOTE_PITCH = [
    'F#3', 'G3', 'G#3', 'A3', 'A#3', 'B3',
    'C4', 'C#4', 'D4', 'D#4', 'E4', 'F4', 'F#4',
    'G4', 'G#4', 'A4', 'A#4', 'B4',
    'C5', 'C#5', 'D5', 'D#5', 'E5', 'F5', 'F#5',
];

const RAIL_KINDS = ['rail', 'powered_rail', 'detector_rail', 'activator_rail'];
const CONTAINER_KINDS = ['dispenser', 'dropper'];

function clampInt(value, min, max, fallback) {
    const n = Math.round(Number(value));
    if (!Number.isFinite(n)) return fallback;
    return Math.max(min, Math.min(max, n));
}

function targetOf(args) {
    return {
        x: Math.floor(Number(args?.x)),
        y: Math.floor(Number(args?.y)),
        z: Math.floor(Number(args?.z)),
    };
}

function callOpts(signal, timeoutMs = 30_000) {
    return { priority: 50, timeoutMs, signal };
}

async function placeBlock(ctx, target, blockName, signal) {
    const res = await ctx.bus.run('place_block',
        { ...target, block_name: blockName }, callOpts(signal));
    const text = textOf(res);
    return { ok: text.trim().length > 0 && notFailed(text), text };
}

async function useBlock(ctx, target, signal) {
    const res = await ctx.bus.run('use_on_block', { ...target }, callOpts(signal));
    const text = textOf(res);
    return { ok: text.trim().length > 0 && notFailed(text), text };
}

/** 连续右键 times 次；第一次失败就停，返回真实点击次数。 */
async function useMany(ctx, target, times, signal) {
    const texts = [];
    for (let i = 0; i < times; i++) {
        if (signal?.aborted) throw new Error('aborted');
        const r = await useBlock(ctx, target, signal);
        texts.push(r.text);
        if (!r.ok) return { ok: false, clicks: i + 1, texts, text: r.text };
    }
    return { ok: true, clicks: times, texts, text: texts.join(' ') };
}

// 使用类技能既看背包，也看右键文本；run 里单独保存 useText，
// 避免备注里的「无法/不支持」污染失败判定。
function pressRaw(result) {
    return result?.useText !== undefined ? String(result.useText) : textOf(result);
}

function pressConfirmed(result) {
    const raw = pressRaw(result);
    return raw.trim().length > 0 && PRESS_RE.test(raw) && notFailed(raw);
}

function clickSummary(clicks, click) {
    if (!clicks) return '';
    if (click.ok) return `，右键 ${clicks} 次`;
    return `，右键只成功 ${click.clicks}/${clicks} 次：${click.text.slice(0, 60)}`;
}

function verifyUse(before, after, item, label, result) {
    const delta = inventoryDelta(before, after, item);
    const text = textOf(result);
    if (result?.pressed === false) {
        return {
            ok: false,
            reason: `${label}：${item} 背包变化 ${delta}，但右键交互失败：${text.slice(0, 120)}`,
        };
    }
    const pressOk = pressConfirmed(result);
    const ok = delta < 0 || pressOk;
    return {
        ok,
        reason: ok
            ? `${label}：${item} 背包变化 ${delta}${pressOk ? '，右键文本已确认' : ''}${result?.note ? `；${result.note}` : ''}`
            : `${label}未确认：${item} 背包变化 ${delta}，文本也没有按下/切换/敲响：${text.slice(0, 120) || '没有返回内容'}；${SUPPORT_NOTE}`,
    };
}

function verifyPlace(before, after, item, label, result, note = '') {
    const delta = inventoryDelta(before, after, item);
    const text = textOf(result);
    const ok = delta < 0;
    return {
        ok,
        reason: ok
            ? `${label}：${item} 背包变化 ${delta}${note ? `；${note}` : ''}`
            : `${label}未确认：${item} 背包变化 ${delta}${note ? `；${note}` : ''}；${SUPPORT_NOTE}；${text.slice(0, 120) || '没有返回内容'}`,
    };
}

// 展示框/盔甲架是实体，place_block 只会放方块，必须走 vehicle 插件
// （插件内部用 bot.placeEntity）。verify 仍然只看对应物品是否真的减少。
function entityPlaceSkill({ id, kind, label, itemHint }) {
    return defineSkill({
        id,
        description: `${label}是实体不是方块，place_block 放不了，改由 vehicle 插件（bot.placeEntity）放置；verify 看 ${kind} 物品是否减少。`,
        tags: ['decor', kind, label, '实体', 'vehicle'],
        risk: 'low',
        schema: {
            type: 'object',
            properties: {
                ...XYZ,
                item: { type: 'string', description: itemHint },
            },
            required: ['x', 'y', 'z'],
            additionalProperties: false,
        },
        precheck(args, state) {
            if (inventoryCount(state, kind) <= 0) return `背包里没有 ${kind}，无法放置${label}`;
            const item = String(args?.item || '').trim();
            if (item && inventoryCount(state, item) <= 0) return `背包里没有要用的 ${item}`;
            return null;
        },
        async run(ctx, args, { signal } = {}) {
            const target = targetOf(args);
            const params = { kind, action: 'place', ...target };
            const item = String(args?.item || '').trim();
            if (item) params.item = item;
            const res = await ctx.bus.run('use_plugin',
                { plugin_name: 'vehicle', params }, callOpts(signal, 60_000));
            return { text: textOf(res), plugin: 'vehicle', kind };
        },
        verify(before, after, args, result) {
            const delta = inventoryDelta(before, after, kind);
            const text = textOf(result);
            return {
                ok: delta < 0,
                reason: delta < 0
                    ? `${kind} 背包变化 ${delta}（vehicle 插件 placeEntity 放置${label}）`
                    : `${label}未确认：${kind} 背包变化 ${delta}；${SUPPORT_NOTE}；${text.slice(0, 120) || '插件没有返回内容'}`,
            };
        },
    });
}

export const redstone2Skills = {
    button: defineSkill({
        id: 'button',
        description: '放下按钮（stone_button/oak_button）并按一下；按钮要贴在实心方块上，悬空会被 place_block 拒绝。',
        tags: ['redstone', 'button', '按钮', '开关', '红石'],
        risk: 'low',
        schema: {
            type: 'object',
            properties: {
                ...XYZ,
                block_name: { type: 'string', enum: ['stone_button', 'oak_button'], description: '默认 stone_button' },
            },
            required: ['x', 'y', 'z'],
            additionalProperties: false,
        },
        precheck(args, state) {
            const name = String(args?.block_name || 'stone_button');
            if (inventoryCount(state, name) <= 0) return `背包里没有 ${name}，先合成或收集按钮`;
            return null;
        },
        async run(ctx, args, { signal } = {}) {
            const name = String(args?.block_name || 'stone_button');
            const target = targetOf(args);
            const placed = await placeBlock(ctx, target, name, signal);
            if (!placed.ok) return { text: `按钮没放成：${placed.text}`, pressed: false, block_name: name };
            const used = await useBlock(ctx, target, signal);
            const useText = used.ok ? `${used.text}；按钮已按下` : used.text;
            return {
                text: `${placed.text}；${useText}`,
                pressed: used.ok,
                useText,
                block_name: name,
            };
        },
        verify(before, after, args, result) {
            const name = String(args?.block_name || 'stone_button');
            return verifyUse(before, after, name, '按钮', result);
        },
    }),

    lever: defineSkill({
        id: 'lever',
        description: '放下拉杆并切换开关；on:false 时只放置不点击（新拉杆默认关闭）。',
        tags: ['redstone', 'lever', '拉杆', '开关', '红石'],
        risk: 'low',
        schema: {
            type: 'object',
            properties: {
                ...XYZ,
                block_name: { type: 'string', enum: ['lever'], description: '默认 lever' },
                on: { type: 'boolean', description: 'true 点击一次拉下；false 保持默认关闭；不填则切换一次' },
            },
            required: ['x', 'y', 'z'],
            additionalProperties: false,
        },
        precheck(args, state) {
            if (inventoryCount(state, 'lever') <= 0) return '背包里没有 lever，先合成拉杆';
            return null;
        },
        async run(ctx, args, { signal } = {}) {
            const target = targetOf(args);
            const placed = await placeBlock(ctx, target, 'lever', signal);
            if (!placed.ok) return { text: `拉杆没放成：${placed.text}`, pressed: false };
            if (args?.on === false) {
                return {
                    text: `${placed.text}；按 on:false 只放置，拉杆默认关闭，没有点击`,
                    pressed: undefined,
                    skipped: true,
                    note: '拉杆默认关闭，未点击',
                };
            }
            const used = await useBlock(ctx, target, signal);
            const hint = args?.on === true ? '点击一次拉到开启位' : '点击一次切换开关（状态体层读不到）';
            const useText = used.ok ? `${used.text}；拉杆已切换` : used.text;
            return {
                text: `${placed.text}；${useText}；${hint}`,
                pressed: used.ok,
                useText,
                note: '开关最终状态体层读不到，需玩家确认',
            };
        },
        verify(before, after, args, result) {
            return verifyUse(before, after, 'lever', '拉杆', result);
        },
    }),

    redstone_wire: defineSkill({
        id: 'redstone_wire',
        description: '沿 X 或 Z 方向连续铺 count 格红石粉（物品名 redstone）；每格都要有实体方块承托，悬空由 place_block 报错。',
        tags: ['redstone', 'wire', '红石粉', '线路', '红石'],
        risk: 'low',
        schema: {
            type: 'object',
            properties: {
                ...XYZ,
                count: { type: 'integer', minimum: 1, maximum: 16, description: '默认 1' },
                axis: { type: 'string', enum: ['x', 'z'], description: '默认 x' },
            },
            required: ['x', 'y', 'z'],
            additionalProperties: false,
        },
        precheck(args, state) {
            const count = clampInt(args?.count, 1, 16, 1);
            const have = inventoryCount(state, 'redstone');
            if (have < count) return `背包只有 ${have} 个 redstone，不够铺 ${count} 格`;
            return null;
        },
        async run(ctx, args, { signal } = {}) {
            const count = clampInt(args?.count, 1, 16, 1);
            const axis = args?.axis === 'z' ? 'z' : 'x';
            const base = targetOf(args);
            const placed = [];
            const failed = [];
            for (let i = 0; i < count; i++) {
                if (signal?.aborted) throw new Error('aborted');
                const target = {
                    x: base.x + (axis === 'x' ? i : 0),
                    y: base.y,
                    z: base.z + (axis === 'z' ? i : 0),
                };
                try {
                    const r = await placeBlock(ctx, target, 'redstone', signal);
                    if (r.ok) placed.push(target);
                    else failed.push(`${target.x},${target.y},${target.z}: ${r.text.slice(0, 50)}`);
                } catch (err) {
                    failed.push(`${target.x},${target.y},${target.z}: ${err?.message || err}`);
                }
            }
            return {
                text: `沿 ${axis.toUpperCase()} 轴铺了 ${placed.length}/${count} 格红石粉${failed.length ? `；失败 ${failed.length}：${failed.slice(0, 3).join(' | ')}` : ''}`,
                placed: placed.length,
                count,
                axis,
            };
        },
        verify(before, after, args, result) {
            const delta = inventoryDelta(before, after, 'redstone');
            const wanted = clampInt(args?.count, 1, 16, 1);
            const detail = Number.isInteger(result?.placed) ? `（放好 ${result.placed}/${wanted} 格）` : '';
            return {
                ok: delta < 0,
                reason: delta < 0
                    ? `redstone 背包变化 ${delta}${detail}`
                    : `红石粉没有减少（${delta}）${detail}；${SUPPORT_NOTE}`,
            };
        },
    }),

    repeater: defineSkill({
        id: 'repeater',
        description: '放中继器并按 delay 调延迟：中继器默认 1 刻，点击 delay-1 次对应 1..4 刻；朝向由放置面决定，不能指定。',
        tags: ['redstone', 'repeater', '中继器', '延迟', '红石'],
        risk: 'low',
        schema: {
            type: 'object',
            properties: {
                ...XYZ,
                delay: { type: 'integer', minimum: 1, maximum: 4, description: '默认 1 刻' },
                facing: FACING,
            },
            required: ['x', 'y', 'z'],
            additionalProperties: false,
        },
        precheck(args, state) {
            if (inventoryCount(state, 'repeater') <= 0) return '背包里没有 repeater，先合成中继器';
            return null;
        },
        async run(ctx, args, { signal } = {}) {
            const delay = clampInt(args?.delay, 1, 4, 1);
            const target = targetOf(args);
            const placed = await placeBlock(ctx, target, 'repeater', signal);
            if (!placed.ok) {
                return { text: `中继器没放成：${placed.text}`, delay, clicks: 0, clicksOk: false };
            }
            const clicks = delay - 1;
            const clicked = await useMany(ctx, target, clicks, signal);
            const note = `中继器默认延迟 1 刻，点击 ${clicks} 次对应 ${delay} 刻；${FACING_NOTE}；最终状态回读不了，需玩家确认`;
            return {
                text: `${placed.text}${clickSummary(clicks, clicked)}；${note}`,
                delay,
                clicks,
                clicksOk: clicked.ok,
                note,
            };
        },
        verify(before, after, args, result) {
            const delta = inventoryDelta(before, after, 'repeater');
            const delay = clampInt(args?.delay, 1, 4, 1);
            const clicks = delay - 1;
            const ok = delta < 0 && result?.clicksOk !== false;
            return {
                ok,
                reason: ok
                    ? `repeater 背包变化 ${delta}，目标延迟 ${delay} 刻（点击 ${clicks} 次）；${FACING_NOTE}`
                    : `中继器未确认：repeater 背包变化 ${delta}，点击调延迟 ${result?.clicksOk === false ? '失败' : '未完成'}；${FACING_NOTE}；${SUPPORT_NOTE}`,
            };
        },
    }),

    comparator: defineSkill({
        id: 'comparator',
        description: '放比较器并切模式：默认比较模式，mode=subtract 时右键一次切成减法模式；模式状态体层读不到。',
        tags: ['redstone', 'comparator', '比较器', '减法', '红石'],
        risk: 'low',
        schema: {
            type: 'object',
            properties: {
                ...XYZ,
                mode: { type: 'string', enum: ['compare', 'subtract'], description: '默认 compare' },
            },
            required: ['x', 'y', 'z'],
            additionalProperties: false,
        },
        precheck(args, state) {
            if (inventoryCount(state, 'comparator') <= 0) return '背包里没有 comparator，先合成比较器';
            return null;
        },
        async run(ctx, args, { signal } = {}) {
            const mode = args?.mode === 'subtract' ? 'subtract' : 'compare';
            const target = targetOf(args);
            const placed = await placeBlock(ctx, target, 'comparator', signal);
            if (!placed.ok) return { text: `比较器没放成：${placed.text}`, mode, clicks: 0, clicksOk: false };
            const clicks = mode === 'subtract' ? 1 : 0;
            const clicked = await useMany(ctx, target, clicks, signal);
            const hint = mode === 'subtract'
                ? '默认比较模式，点击 1 次切到减法模式'
                : '保持默认比较模式，未点击';
            return {
                text: `${placed.text}${clickSummary(clicks, clicked)}；${hint}；模式状态体层读不到，需玩家确认`,
                mode,
                clicks,
                clicksOk: clicked.ok,
                note: '比较/减法模式状态体层读不到，需玩家确认',
            };
        },
        verify(before, after, args, result) {
            const delta = inventoryDelta(before, after, 'comparator');
            const mode = args?.mode === 'subtract' ? 'subtract' : 'compare';
            const ok = delta < 0 && result?.clicksOk !== false;
            return {
                ok,
                reason: ok
                    ? `comparator 背包变化 ${delta}，目标模式 ${mode}；模式最终状态体层读不到`
                    : `比较器未确认：comparator 背包变化 ${delta}，目标模式 ${mode}，模式状态读不到；${SUPPORT_NOTE}`,
            };
        },
    }),

    piston: defineSkill({
        id: 'piston',
        description: '放活塞/粘性活塞；需要贴着实心方块，悬空会失败。朝向由放置面决定，体层无法保证。',
        tags: ['redstone', 'piston', '活塞', '粘性活塞', '红石'],
        risk: 'low',
        schema: {
            type: 'object',
            properties: {
                ...XYZ,
                sticky: { type: 'boolean', description: 'true 放粘性活塞' },
                facing: FACING,
            },
            required: ['x', 'y', 'z'],
            additionalProperties: false,
        },
        precheck(args, state) {
            const item = args?.sticky ? 'sticky_piston' : 'piston';
            if (inventoryCount(state, item) <= 0) return `背包里没有 ${item}；活塞还必须贴着实心方块，不能悬空`;
            return null;
        },
        async run(ctx, args, { signal } = {}) {
            const item = args?.sticky ? 'sticky_piston' : 'piston';
            const target = targetOf(args);
            const placed = await placeBlock(ctx, target, item, signal);
            if (!placed.ok) return { text: `活塞没放成：${placed.text}`, item };
            return {
                text: `${placed.text}；${FACING_NOTE}；${SUPPORT_NOTE}`,
                item,
                note: `${FACING_NOTE}；${SUPPORT_NOTE}`,
            };
        },
        verify(before, after, args, result) {
            const item = args?.sticky ? 'sticky_piston' : 'piston';
            return verifyPlace(before, after, item, '活塞', result,
                `${FACING_NOTE}；朝向/推出方向体层无法验证`);
        },
    }),

    observer: defineSkill({
        id: 'observer',
        description: '放观察者；朝向/检测面由放置面决定，体层不能指定，可能不是你想要的朝向。',
        tags: ['redstone', 'observer', '观察者', '检测', '红石'],
        risk: 'low',
        schema: {
            type: 'object',
            properties: { ...XYZ, facing: FACING },
            required: ['x', 'y', 'z'],
            additionalProperties: false,
        },
        precheck(args, state) {
            if (inventoryCount(state, 'observer') <= 0) return '背包里没有 observer，先合成观察者';
            return null;
        },
        async run(ctx, args, { signal } = {}) {
            const target = targetOf(args);
            const placed = await placeBlock(ctx, target, 'observer', signal);
            if (!placed.ok) return { text: `观察者没放成：${placed.text}` };
            return { text: `${placed.text}；${FACING_NOTE}`, note: FACING_NOTE };
        },
        verify(before, after, args, result) {
            return verifyPlace(before, after, 'observer', '观察者', result, `${FACING_NOTE}；检测方向体层无法验证`);
        },
    }),

    note_block: defineSkill({
        id: 'note_block',
        description: '放音符盒并右键调音 tune 次（0..24 档，默认第 0 档）；reason 会写出对应音高。',
        tags: ['redstone', 'note_block', '音符盒', '音乐', '装饰'],
        risk: 'low',
        schema: {
            type: 'object',
            properties: {
                ...XYZ,
                tune: { type: 'integer', minimum: 0, maximum: 24, description: '右键次数/音高档位，默认 0' },
            },
            required: ['x', 'y', 'z'],
            additionalProperties: false,
        },
        precheck(args, state) {
            if (inventoryCount(state, 'note_block') <= 0) return '背包里没有 note_block，先合成音符盒';
            return null;
        },
        async run(ctx, args, { signal } = {}) {
            const tune = clampInt(args?.tune, 0, 24, 0);
            const pitch = NOTE_PITCH[tune];
            const target = targetOf(args);
            const placed = await placeBlock(ctx, target, 'note_block', signal);
            if (!placed.ok) {
                return { text: `音符盒没放成：${placed.text}`, tune, pitch, clicks: 0, clickedOk: false };
            }
            const clicked = await useMany(ctx, target, tune, signal);
            return {
                text: `${placed.text}${clickSummary(tune, clicked)}；音高 ${pitch}（tune=${tune}，右键 ${tune} 次）`,
                tune,
                pitch,
                clicks: tune,
                clickedOk: clicked.ok,
            };
        },
        verify(before, after, args, result) {
            const delta = inventoryDelta(before, after, 'note_block');
            const tune = clampInt(args?.tune, 0, 24, 0);
            const pitch = NOTE_PITCH[tune];
            const ok = delta < 0 && result?.clickedOk !== false;
            return {
                ok,
                reason: ok
                    ? `note_block 背包变化 ${delta}；音高 ${pitch}（tune=${tune}，右键 ${tune} 次）`
                    : `音符盒未确认：note_block 背包变化 ${delta}，音高 ${pitch} 未调到（目标 tune=${tune}）；${SUPPORT_NOTE}`,
            };
        },
    }),

    bell: defineSkill({
        id: 'bell',
        description: '放钟并右键敲响；钟要贴在实心方块上，敲击音效由玩家确认。',
        tags: ['bell', '钟', '装饰', '村庄'],
        risk: 'low',
        schema: {
            type: 'object',
            properties: { ...XYZ },
            required: ['x', 'y', 'z'],
            additionalProperties: false,
        },
        precheck(args, state) {
            if (inventoryCount(state, 'bell') <= 0) return '背包里没有 bell，先收集钟';
            return null;
        },
        async run(ctx, args, { signal } = {}) {
            const target = targetOf(args);
            const placed = await placeBlock(ctx, target, 'bell', signal);
            if (!placed.ok) return { text: `钟没放成：${placed.text}`, pressed: false };
            const used = await useBlock(ctx, target, signal);
            const useText = used.ok ? `${used.text}；钟已敲响` : used.text;
            return {
                text: `${placed.text}；${useText}；音效需玩家确认`,
                pressed: used.ok,
                useText,
                note: '敲钟音效体层无法验证',
            };
        },
        verify(before, after, args, result) {
            const delta = inventoryDelta(before, after, 'bell');
            const text = textOf(result);
            if (result?.pressed === false) {
                return { ok: false, reason: `钟：bell 背包变化 ${delta}，但敲击失败：${text.slice(0, 120)}` };
            }
            const rang = pressConfirmed(result) && /敲|响|右键交互/.test(pressRaw(result));
            return {
                ok: delta < 0 && rang,
                reason: delta < 0 && rang
                    ? `bell 背包变化 ${delta}，敲钟文本已确认`
                    : `钟未确认：bell 背包变化 ${delta}，缺少敲响文本：${text.slice(0, 120) || '没有返回内容'}`,
            };
        },
    }),

    beacon: defineSkill({
        id: 'beacon',
        description: '放信标（需要金字塔基座）；效果选择需要信标 GUI，体层不支持，本技能只负责放置。',
        tags: ['beacon', '信标', '效果', '装饰'],
        risk: 'low',
        schema: {
            type: 'object',
            properties: {
                ...XYZ,
                effect: { type: 'string', description: '期望效果名，仅记录；体层不能设置' },
            },
            required: ['x', 'y', 'z'],
            additionalProperties: false,
        },
        precheck(args, state) {
            if (inventoryCount(state, 'beacon') <= 0) return '背包里没有 beacon，先合成信标';
            return null;
        },
        async run(ctx, args, { signal } = {}) {
            const target = targetOf(args);
            const effect = String(args?.effect || '').trim();
            const placed = await placeBlock(ctx, target, 'beacon', signal);
            if (!placed.ok) {
                return { text: `信标没放成：${placed.text}`, effectApplied: false, effect };
            }
            return {
                text: `${placed.text}；信标已放，效果需玩家/GUI${effect ? `（目标效果 ${effect}）` : ''}，体层只负责放置`,
                effectApplied: false,
                effect,
                note: '信标已放，效果需玩家/GUI',
            };
        },
        verify(before, after, args, result) {
            const delta = inventoryDelta(before, after, 'beacon');
            const effect = String(result?.effect || args?.effect || '').trim();
            const detail = effect ? `，目标效果 ${effect}` : '';
            return {
                ok: delta < 0,
                reason: delta < 0
                    ? `信标背包变化 ${delta}；信标已放，效果需玩家/GUI${detail}`
                    : `信标未放下：beacon 背包变化 ${delta}；效果选择同样需玩家/GUI${detail}；${SUPPORT_NOTE}`,
            };
        },
    }),

    // 展示框/盔甲架由 vehicle 插件的 bot.placeEntity 放置；不要用 place_block。
    item_frame: entityPlaceSkill({
        id: 'item_frame',
        kind: 'item_frame',
        label: '物品展示框',
        itemHint: '可选：要放进展示框的物品名',
    }),

    armor_stand: entityPlaceSkill({
        id: 'armor_stand',
        kind: 'armor_stand',
        label: '盔甲架',
        itemHint: '可选：要给盔甲架装备的物品名',
    }),

    rail: defineSkill({
        id: 'rail',
        description: '沿 +X 方向连续铺 count 格铁轨（rail/powered_rail/detector_rail/activator_rail）；转弯和上下坡需玩家补。',
        tags: ['rail', '铁轨', '矿车', '交通', '红石'],
        risk: 'low',
        schema: {
            type: 'object',
            properties: {
                ...XYZ,
                kind: { type: 'string', enum: RAIL_KINDS, description: '默认 rail' },
                count: { type: 'integer', minimum: 1, maximum: 16, description: '默认 1' },
            },
            required: ['x', 'y', 'z'],
            additionalProperties: false,
        },
        precheck(args, state) {
            const kind = RAIL_KINDS.includes(args?.kind) ? args.kind : 'rail';
            const count = clampInt(args?.count, 1, 16, 1);
            const have = inventoryCount(state, kind);
            if (have < count) return `背包只有 ${have} 个 ${kind}，不够铺 ${count} 格`;
            return null;
        },
        async run(ctx, args, { signal } = {}) {
            const kind = RAIL_KINDS.includes(args?.kind) ? args.kind : 'rail';
            const count = clampInt(args?.count, 1, 16, 1);
            const base = targetOf(args);
            const placed = [];
            const failed = [];
            for (let i = 0; i < count; i++) {
                if (signal?.aborted) throw new Error('aborted');
                const target = { x: base.x + i, y: base.y, z: base.z };
                try {
                    const r = await placeBlock(ctx, target, kind, signal);
                    if (r.ok) placed.push(target);
                    else failed.push(`${target.x},${target.y},${target.z}: ${r.text.slice(0, 50)}`);
                } catch (err) {
                    failed.push(`${target.x},${target.y},${target.z}: ${err?.message || err}`);
                }
            }
            return {
                text: `沿 +X 铺了 ${placed.length}/${count} 格 ${kind}${failed.length ? `；失败 ${failed.length}：${failed.slice(0, 3).join(' | ')}` : ''}`,
                placed: placed.length,
                count,
                kind,
            };
        },
        verify(before, after, args, result) {
            const kind = RAIL_KINDS.includes(args?.kind) ? args.kind : 'rail';
            const delta = inventoryDelta(before, after, kind);
            const wanted = clampInt(args?.count, 1, 16, 1);
            const detail = Number.isInteger(result?.placed) ? `（放好 ${result.placed}/${wanted} 格）` : '';
            return {
                ok: delta < 0,
                reason: delta < 0
                    ? `${kind} 背包变化 ${delta}${detail}`
                    : `铁轨没有减少（${delta}）${detail}；${SUPPORT_NOTE}`,
            };
        },
    }),

    dispenser_place: defineSkill({
        id: 'dispenser_place',
        description: '放发射器/投掷器；装填需要打开 GUI，体层不支持，只做放置，装填需玩家。',
        tags: ['redstone', 'dispenser', 'dropper', '发射器', '投掷器', '装填'],
        risk: 'low',
        schema: {
            type: 'object',
            properties: {
                ...XYZ,
                kind: { type: 'string', enum: CONTAINER_KINDS, description: '默认 dispenser' },
                facing: FACING,
            },
            required: ['x', 'y', 'z'],
            additionalProperties: false,
        },
        precheck(args, state) {
            // schema 已禁止这些参数；这里再挡一次，避免有人绕过注册表直接调用。
            if (args?.load_item || args?.load || args?.items) {
                return `装填需玩家：体层 chest_action 不能操作发射器/投掷器 GUI，本技能只放方块`;
            }
            const kind = CONTAINER_KINDS.includes(args?.kind) ? args.kind : 'dispenser';
            if (inventoryCount(state, kind) <= 0) return `背包里没有 ${kind}，先合成发射器/投掷器`;
            return null;
        },
        async run(ctx, args, { signal } = {}) {
            const kind = CONTAINER_KINDS.includes(args?.kind) ? args.kind : 'dispenser';
            const target = targetOf(args);
            const placed = await placeBlock(ctx, target, kind, signal);
            if (!placed.ok) {
                return { text: `${kind} 没放成：${placed.text}；${GUI_NOTE}`, kind, loaded: false };
            }
            return {
                text: `${placed.text}；${FACING_NOTE}；${GUI_NOTE}`,
                kind,
                loaded: false,
                note: GUI_NOTE,
            };
        },
        verify(before, after, args, result) {
            const kind = CONTAINER_KINDS.includes(args?.kind) ? args.kind : 'dispenser';
            const delta = inventoryDelta(before, after, kind);
            return {
                ok: delta < 0,
                reason: delta < 0
                    ? `${kind} 背包变化 ${delta}，只完成放置；装填需玩家（体层不能打开 GUI）`
                    : `${kind} 未放下：背包变化 ${delta}；装填需玩家（体层不能打开 GUI）；${SUPPORT_NOTE}`,
            };
        },
    }),

    hopper_place: defineSkill({
        id: 'hopper_place',
        description: '放漏斗；漏斗朝向（含朝下）由放置面和潜行状态决定，体层不能指定。',
        tags: ['redstone', 'hopper', '漏斗', '物流', '收纳'],
        risk: 'low',
        schema: {
            type: 'object',
            properties: { ...XYZ, facing: FACING },
            required: ['x', 'y', 'z'],
            additionalProperties: false,
        },
        precheck(args, state) {
            if (inventoryCount(state, 'hopper') <= 0) return '背包里没有 hopper，先合成漏斗';
            return null;
        },
        async run(ctx, args, { signal } = {}) {
            const target = targetOf(args);
            const placed = await placeBlock(ctx, target, 'hopper', signal);
            if (!placed.ok) return { text: `漏斗没放成：${placed.text}` };
            const note = `漏斗朝向（含朝下）由放置面/潜行状态决定，place_block 不能指定，实际输出方向可能不对`;
            return { text: `${placed.text}；${note}`, note };
        },
        verify(before, after, args, result) {
            return verifyPlace(before, after, 'hopper', '漏斗', result,
                '漏斗朝向由放置面决定，体层无法验证输出方向');
        },
    }),

    redstone_clock: defineSkill({
        id: 'redstone_clock',
        description: '用 2 个中继器 + 2 格红石粉摆一个 2x2 时钟环路，period 1..5 刻按两只中继器延迟分配；朝向需玩家确认，技能不会启动或持续执行循环。',
        tags: ['redstone', 'clock', '时钟', '中继器', '红石'],
        risk: 'medium',
        schema: {
            type: 'object',
            properties: {
                ...XYZ,
                period: { type: 'integer', minimum: 1, maximum: 5, description: '目标周期（刻），默认 1' },
            },
            required: ['x', 'y', 'z'],
            additionalProperties: false,
        },
        precheck(args, state) {
            const repeater = inventoryCount(state, 'repeater');
            const dust = inventoryCount(state, 'redstone');
            if (repeater < 2) return `背包只有 ${repeater} 个 repeater，时钟需要 2 个中继器`;
            if (dust < 2) return `背包只有 ${dust} 个 redstone，时钟需要 2 格红石粉`;
            return null;
        },
        async run(ctx, args, { signal } = {}) {
            const period = clampInt(args?.period, 1, 5, 1);
            // 两只中继器延迟相加接近 period；两只最少也有 1+1=2 刻。
            const delayA = Math.min(4, Math.max(1, Math.ceil(period / 2)));
            const delayB = Math.min(4, Math.max(1, period - delayA));
            const base = targetOf(args);
            const steps = [
                { target: { x: base.x, y: base.y, z: base.z }, block: 'repeater', delay: delayA },
                { target: { x: base.x, y: base.y, z: base.z + 1 }, block: 'repeater', delay: delayB },
                { target: { x: base.x + 1, y: base.y, z: base.z }, block: 'redstone', delay: 1 },
                { target: { x: base.x + 1, y: base.y, z: base.z + 1 }, block: 'redstone', delay: 1 },
            ];
            const failed = [];
            let placedCount = 0;
            let clicksOk = true;
            for (const step of steps) {
                if (signal?.aborted) throw new Error('aborted');
                try {
                    const r = await placeBlock(ctx, step.target, step.block, signal);
                    if (!r.ok) {
                        failed.push(`${step.block}@${step.target.x},${step.target.y},${step.target.z}: ${r.text.slice(0, 50)}`);
                        continue;
                    }
                    placedCount++;
                    const clicks = step.block === 'repeater' ? step.delay - 1 : 0;
                    if (clicks > 0) {
                        const clicked = await useMany(ctx, step.target, clicks, signal);
                        if (!clicked.ok) {
                            clicksOk = false;
                            failed.push(`中继器调延迟失败：${clicked.text.slice(0, 50)}`);
                        }
                    }
                } catch (err) {
                    failed.push(`${step.block}: ${err?.message || err}`);
                }
            }
            const note = `2x2 方环只是时钟布局，${FACING_NOTE}；实际周期/接线需玩家确认，本技能不会启动或持续执行循环`;
            const periodNote = period < 2 ? '两只中继器最短 2 刻，period=1 无法精确实现；' : '';
            return {
                text: `时钟布局 ${placedCount}/4 块（中继器延迟 ${delayA}+${delayB} 刻，目标 period=${period}）${failed.length ? `；失败：${failed.slice(0, 3).join(' | ')}` : ''}；${periodNote}${note}`,
                placedCount,
                period,
                delayA,
                delayB,
                clicksOk,
                note,
            };
        },
        verify(before, after, args, result) {
            const repeaterDelta = inventoryDelta(before, after, 'repeater');
            const dustDelta = inventoryDelta(before, after, 'redstone');
            const ok = repeaterDelta < 0 && dustDelta < 0 && result?.clicksOk !== false;
            const complete = repeaterDelta <= -2 && dustDelta <= -2;
            const detail = `中继器 ${repeaterDelta}、红石粉 ${dustDelta}（计划各 2 个${complete ? '，数量齐全' : '，数量不完整'}）`;
            return {
                ok,
                reason: ok
                    ? `${detail}；${FACING_NOTE}；未启动循环执行`
                    : `${detail}，材料没有减少或调延迟失败；${FACING_NOTE}；${SUPPORT_NOTE}；未启动循环执行`,
            };
        },
    }),

    lamp: defineSkill({
        id: 'lamp',
        description: '放红石灯，并在旁边放红石粉和拉杆、拉下拉杆给信号；灯是否点亮体层读不到，需玩家确认。',
        tags: ['redstone', 'lamp', '红石灯', '照明', '信号'],
        risk: 'low',
        schema: {
            type: 'object',
            properties: {
                ...XYZ,
                block_name: { type: 'string', enum: ['redstone_lamp'], description: '默认 redstone_lamp' },
            },
            required: ['x', 'y', 'z'],
            additionalProperties: false,
        },
        precheck(args, state) {
            const lampName = String(args?.block_name || 'redstone_lamp');
            if (inventoryCount(state, lampName) <= 0) return `背包里没有 ${lampName}，先合成红石灯`;
            if (inventoryCount(state, 'lever') <= 0) return '背包里没有 lever，红石灯需要一个拉杆当开关';
            if (inventoryCount(state, 'redstone') <= 0) return '背包里没有 redstone，红石灯需要红石粉接线';
            return null;
        },
        async run(ctx, args, { signal } = {}) {
            const lampName = String(args?.block_name || 'redstone_lamp');
            const base = targetOf(args);
            const dustTarget = { x: base.x + 1, y: base.y, z: base.z };
            const leverTarget = { x: base.x + 2, y: base.y, z: base.z };

            const lampRes = await placeBlock(ctx, base, lampName, signal);
            if (!lampRes.ok) return { text: `红石灯没放成：${lampRes.text}`, pressed: false };
            const dustRes = await placeBlock(ctx, dustTarget, 'redstone', signal);
            if (!dustRes.ok) return { text: `${lampRes.text}；红石粉没放成：${dustRes.text}`, pressed: false };
            const leverRes = await placeBlock(ctx, leverTarget, 'lever', signal);
            if (!leverRes.ok) return { text: `${lampRes.text}；${dustRes.text}；拉杆没放成：${leverRes.text}`, pressed: false };
            const used = await useBlock(ctx, leverTarget, signal);
            const note = '灯是否点亮体层读不到；拉杆/红石粉的附着面与朝向由放置面决定，需玩家确认';
            return {
                text: `${lampRes.text}；${dustRes.text}；${leverRes.text}；${used.text}；${note}`,
                pressed: used.ok,
                useText: used.text,
                note,
            };
        },
        verify(before, after, args, result) {
            const lampName = String(args?.block_name || 'redstone_lamp');
            const lampDelta = inventoryDelta(before, after, lampName);
            const leverDelta = inventoryDelta(before, after, 'lever');
            const dustDelta = inventoryDelta(before, after, 'redstone');
            const ok = lampDelta < 0 && leverDelta < 0 && dustDelta < 0 && result?.pressed !== false;
            const detail = `${lampName} ${lampDelta}、lever ${leverDelta}、redstone ${dustDelta}`;
            return {
                ok,
                reason: ok
                    ? `红石灯链路材料已消耗（${detail}）；灯是否点亮体层读不到，需玩家确认`
                    : `红石灯未确认：${detail}，材料不完整或拉杆没拉动；${SUPPORT_NOTE}`,
            };
        },
    }),
};
