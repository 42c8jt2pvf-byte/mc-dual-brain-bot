// Test-only machine simulator: it deliberately produces an output only after
// an input was actually inserted and a poll elapsed. It is not a GTCEu model;
// it exists so E2E tests do not pre-seed the product they later "extract".
const item = (id, count) => ({ id, count, nbtHash: null });

const SLOT_IN = 0;
const SLOT_OUT = 1;

export function createMachineSim(sim, {
    key = '1,64,0',
    position = { x: 1, y: 64, z: 0 },
    machineId = 'gtceu:lv_macerator',
    recipe,
    inputItem = recipe?.inputs?.[0]?.item || 'gtceu:raw_copper',
    outputItem = recipe?.outputs?.[0]?.item || 'gtceu:crushed_copper_ore',
    outputCount = recipe?.outputs?.[0]?.count || 2,
    tier = recipe?.tier || 'LV',
} = {}) {
    let progress = 0;
    return {
        get progress() { return progress; },
        machine() {
            let state = sim.getState();
            let container = state.container;
            if (container) {
                const slot = (index) => container.slots?.find((s) => s.slot === index) || { slot: index, empty: true, item: null };
                const input = slot(SLOT_IN);
                const output = slot(SLOT_OUT);
                if (input?.item?.id === inputItem && !output?.item) {
                    if (progress === 0) {
                        progress = 100;
                    } else {
                        sim.debug.setContainerItem(key, SLOT_IN, null);
                        sim.debug.setContainerItem(key, SLOT_OUT, item(outputItem, outputCount));
                        progress = 200;
                    }
                } else if (output?.item) {
                    progress = 200;
                }
                state = sim.getState();
                container = state.container;
            }
            const slot = (index) => {
                const s = container?.slots?.find((x) => x.slot === index);
                return s ? { slot: index, empty: false, item: s.item } : { slot: index, empty: true, item: null };
            };
            return {
                schemaVersion: 'gtm.v1', fingerprint: 'sha256:sim', id: machineId,
                dimension: state.body.dimension, position: { ...position }, tier,
                euStored: 1000, euCapacity: 1000, progress, maxProgress: 200,
                recipeId: recipe?.id || null,
                inputs: [slot(SLOT_IN)], outputs: [slot(SLOT_OUT)],
                fluidInputs: [], fluidOutputs: [],
                maintenance: { ok: true, problems: [] }, structure: { formed: true, errors: [] },
                source: 'gtceu',
            };
        },
    };
}

export { item };
