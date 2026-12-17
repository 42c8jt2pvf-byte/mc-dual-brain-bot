// Recipe-kind predicates shared by the planner and the typed skills.
//
// M1's body `craft` action drives a crafting table/recipe book only. Furnace
// style blocks need a Pack-authoritative BlockEntity readback that does not
// exist in M1, so both layers must agree that these recipes are not executable.

export function isFurnaceRecipe(raw) {
    const machine = String(raw?.machine || '').toLowerCase();
    const type = String(raw?.type || '').toLowerCase();
    return machine === 'minecraft:furnace'
        || machine === 'minecraft:blast_furnace'
        || machine === 'minecraft:smoker'
        || /^minecraft:(smelting|blasting|smoking|campfire)/.test(type);
}
