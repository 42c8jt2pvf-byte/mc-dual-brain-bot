package icu.jiangjiangze.dafeiyunative;

import java.util.Set;

/** Pure decisions shared by the Paper adapter and offline tests. */
final class NativePolicy {
    static final int MAX_BATCH = 16, MAX_QUEUE = 64, MAX_BODY = 16384;
    static final Set<String> OPS = Set.of("walk_to","follow_player","look_at","mine_block",
        "place_block","craft","farm_harvest_replant","plant_sapling","chest_store",
        "chest_take","eat","chat","emote","wait");
    static final Set<String> MUTATING = Set.of("mine_block","place_block","farm_harvest_replant",
        "plant_sapling","chest_store","chest_take");
    static boolean writable(boolean enabled, String configuredWorld, String world) {
        return enabled && configuredWorld != null && !configuredWorld.isBlank() && configuredWorld.equals(world);
    }
    static String followEnd(boolean online, boolean sameWorld, double distance, double goal,
                            boolean expired) {
        if (!online) return "player_not_found";
        if (!sameWorld) return "player_other_world";
        if (!expired) return null;
        return Double.isFinite(distance) && distance <= goal ? "followed" : "follow_timeout";
    }
    static boolean numericOK(String key, double value) {
        if (!Double.isFinite(value)) return false;
        return switch (key) {
            case "duration_sec", "seconds" -> value >= 0 && value <= 60;
            case "radius" -> value > 0 && value <= 16;
            case "distance" -> value > 0 && value <= 8;
            case "count" -> value >= 1 && value <= 64 && value == Math.rint(value);
            case "x", "z" -> Math.abs(value) <= 30_000_000;
            case "y" -> Math.abs(value) <= 2048;
            case "dx", "dz" -> Math.abs(value) <= 32;
            default -> false;
        };
    }
    private NativePolicy() {}
}
