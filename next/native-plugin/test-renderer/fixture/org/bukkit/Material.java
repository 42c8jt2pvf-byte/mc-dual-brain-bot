package org.bukkit;
// Test-only compile shim: the raster tests consume synthetic voxel IDs,
// never Bukkit material classification. Do not include this in a plugin JAR.
public enum Material {
    AIR, BARREL, BEETROOTS, BLAST_FURNACE, CARROTS, CHEST, COARSE_DIRT, CRAFTING_TABLE, DANDELION, DIRT, ENDER_CHEST, FARMLAND, FERN, FURNACE, GLOWSTONE, GRASS_BLOCK, LANTERN, LAVA, MUD, PODZOL, POPPY, POTATOES, ROOTED_DIRT, SHORT_GRASS, SMOKER, SUGAR_CANE, TALL_GRASS, TRAPPED_CHEST, WATER, WHEAT;
    public boolean isAir() { return this == AIR; }
    public boolean isSolid() { return this != AIR; }
}
