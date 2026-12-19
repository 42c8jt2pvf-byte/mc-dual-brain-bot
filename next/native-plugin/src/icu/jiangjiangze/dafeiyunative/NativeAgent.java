package icu.jiangjiangze.dafeiyunative;

import com.destroystokyo.paper.profile.PlayerProfile;
import com.google.gson.Gson;
import com.google.gson.GsonBuilder;
import com.google.gson.JsonArray;
import com.google.gson.JsonElement;
import com.google.gson.JsonObject;
import net.kyori.adventure.text.Component;
import org.bukkit.Bukkit;
import org.bukkit.Color;
import org.bukkit.Location;
import org.bukkit.Material;
import org.bukkit.Particle;
import org.bukkit.Sound;
import org.bukkit.World;
import org.bukkit.block.Block;
import org.bukkit.block.BlockState;
import org.bukkit.block.Container;
import org.bukkit.block.data.Ageable;
import org.bukkit.entity.ArmorStand;
import org.bukkit.entity.Entity;
import org.bukkit.entity.EntityType;
import org.bukkit.entity.Item;
import org.bukkit.entity.LivingEntity;
import org.bukkit.entity.Monster;
import org.bukkit.entity.Player;
import org.bukkit.inventory.EntityEquipment;
import org.bukkit.inventory.Inventory;
import org.bukkit.inventory.ItemStack;
import org.bukkit.inventory.meta.LeatherArmorMeta;
import org.bukkit.inventory.meta.SkullMeta;
import org.bukkit.profile.PlayerTextures;
import org.bukkit.util.EulerAngle;

import java.io.File;
import java.io.IOException;
import java.net.URI;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.util.ArrayDeque;
import java.util.ArrayList;
import java.util.Collection;
import java.util.Collections;
import java.util.Comparator;
import java.util.Deque;
import java.util.HashMap;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.ConcurrentLinkedQueue;
import java.util.function.Consumer;

/**
 * Server-Native Pure-Survival Agent ("dafeiyu") running at 20 TPS directly inside Paper JVM.
 */
public final class NativeAgent {

    private static final String SKIN_URL = "http://textures.minecraft.net/texture/7e504055c421dc4dec76586c9b9e54ef8e2f6b6f430dfd4671f67b6f7813b445";
    private static final double BASE_X = -318.5;
    private static final double BASE_Y = 64.0;
    private static final double BASE_Z = 134.5;

    private final DaFeiYuNativePlugin plugin;
    private final File stateFile;
    private final Gson gson = new GsonBuilder().setPrettyPrinting().create();
    private final Consumer<String> sseBroadcaster;

    // Avatar entity
    private ArmorStand avatar;
    private UUID avatarUuid;
    private String worldName = "world";
    private double x = BASE_X, y = BASE_Y, z = BASE_Z;
    private float yaw = 0f, pitch = 0f;

    // Pure-survival stats & inventory
    private double health = 20.0;
    private int food = 20;
    private final Map<String, Integer> inventory = new LinkedHashMap<>();
    private String heldItemName = "";

    // Metrics
    private int totalMined = 0;
    private int totalPlaced = 0;
    private int totalCrafted = 0;
    private double totalWalked = 0.0;

    // Intent queue & active intent
    private final ConcurrentLinkedQueue<JsonObject> intentQueue = new ConcurrentLinkedQueue<>();
    private JsonObject activeIntent = null;
    private long activeIntentStartTick = 0;
    private int mineTicksRemaining = 0;
    private Block miningTargetBlock = null;
    private long lastActionEndTick = 0;
    private long tickCount = 0;
    private long lastHurtTick = -200;
    private long lastGreetTick = -200;
    private long lastFallbackTick = -200;
    private long lastSaveTick = 0;
    private double walkPhase = 0.0;
    private String activeStatus = "idle";
    private String lastResult = "ready";

    // Recent chat & action logs
    private final Deque<JsonObject> recentChat = new ArrayDeque<>();
    private final Deque<JsonObject> recentLogs = new ArrayDeque<>();

    // Cached thread-safe snapshots for HTTP /state, /fpv.png, /map.png
    private volatile VoxelRenderer.WorldSnapshot latestSnapshot = null;
    private volatile String latestStateJson = "{}";

    public NativeAgent(DaFeiYuNativePlugin plugin, File stateFile, Consumer<String> sseBroadcaster) {
        this.plugin = plugin;
        this.stateFile = stateFile;
        this.sseBroadcaster = sseBroadcaster;
    }

    public void init() {
        loadState();
        ensureAvatar();
        captureSnapshotAndState();
    }

    public void shutdown() {
        saveState();
        if (avatar != null && !avatar.isDead()) {
            avatar.remove();
        }
    }

    public VoxelRenderer.WorldSnapshot getLatestSnapshot() {
        return latestSnapshot;
    }

    public String getLatestStateJson() {
        return latestStateJson;
    }

    public int getQueueSize() {
        return intentQueue.size() + (activeIntent != null ? 1 : 0);
    }

    public String getStatusSummary() {
        return String.format("dafeiyu @ (%.1f, %.1f, %.1f) HP=%.1f Food=%d Status=%s Queue=%d InvTypes=%d",
                x, y, z, health, food, activeStatus, getQueueSize(), inventory.size());
    }

    public void teleportTo(Location loc) {
        if (loc == null || loc.getWorld() == null) return;
        this.worldName = loc.getWorld().getName();
        this.x = loc.getX();
        this.y = loc.getY();
        this.z = loc.getZ();
        this.yaw = loc.getYaw();
        this.pitch = 0f;
        if (avatar != null && !avatar.isDead()) {
            avatar.teleport(new Location(loc.getWorld(), x, y, z, yaw, pitch));
        }
        saveState();
    }

    public void recordIncomingChat(String sender, String message) {
        synchronized (recentChat) {
            JsonObject obj = new JsonObject();
            obj.addProperty("ts", System.currentTimeMillis());
            obj.addProperty("sender", sender);
            obj.addProperty("message", message);
            recentChat.addLast(obj);
            while (recentChat.size() > 25) recentChat.removeFirst();
        }
        JsonObject ev = new JsonObject();
        ev.addProperty("type", "chat");
        ev.addProperty("sender", sender);
        ev.addProperty("message", message);
        sseBroadcaster.accept(gson.toJson(ev));
    }

    public JsonObject enqueueIntents(JsonObject payload) {
        if (payload.has("replace") && (!payload.get("replace").isJsonPrimitive() || !payload.getAsJsonPrimitive("replace").isBoolean())) return rejected("invalid_replace");
        boolean replace = payload.has("replace") && payload.get("replace").getAsBoolean();
        List<JsonObject> accepted = new ArrayList<>();
        JsonArray batch = new JsonArray();
        if (payload.has("intents") && payload.get("intents").isJsonArray()) batch = payload.getAsJsonArray("intents");
        else if (payload.has("op")) batch.add(payload);
        if (batch.size() == 0 || batch.size() > NativePolicy.MAX_BATCH ||
                (!replace && getQueueSize() + batch.size() > NativePolicy.MAX_QUEUE))
            return rejected("batch_or_queue_limit");
        for (JsonElement el : batch) {
            if (!el.isJsonObject()) return rejected("invalid_intent");
            JsonObject intent = el.getAsJsonObject();
            String op = str(intent, "op", "").toLowerCase(Locale.ROOT);
            if (!NativePolicy.OPS.contains(op)) return rejected("unknown_op");
            if (NativePolicy.MUTATING.contains(op) && !mayMutate(getWorld())) return rejected("world_read_only");
            for (var entry : intent.entrySet()) {
                var val = entry.getValue();
                if (!val.isJsonPrimitive()) return rejected("invalid_argument");
                String key = entry.getKey();
                if (java.util.Set.of("x","y","z","dx","dz","radius","seconds","duration_sec","distance","count").contains(key)) {
                    if (!val.getAsJsonPrimitive().isNumber() || !NativePolicy.numericOK(key, val.getAsDouble()))
                        return rejected("number_out_of_range");
                } else if (!val.getAsJsonPrimitive().isString() || val.getAsString().length() > 256)
                    return rejected("invalid_text");
            }
            if (op.equals("chat") && str(intent, "message", "").isBlank()) return rejected("empty_chat");
            if (op.equals("emote") && !java.util.Set.of("wave","jump_happy","crouch_greet","spin_look").contains(str(intent,"type","wave"))) return rejected("invalid_emote");
            accepted.add(intent.deepCopy());
        }
        // Validate the entire batch before clearing or queuing any action.
        if (replace) { intentQueue.clear(); activeIntent = null; miningTargetBlock = null; mineTicksRemaining = 0; }
        String batchId = UUID.randomUUID().toString();
        for (int i = 0; i < accepted.size(); i++) {
            accepted.get(i).addProperty("_batchId", batchId);
            accepted.get(i).addProperty("_index", i);
        }
        intentQueue.addAll(accepted);
        JsonObject res = new JsonObject();
        res.addProperty("ok", true);
        res.addProperty("status", "queued");
        res.addProperty("batchId", batchId);
        res.addProperty("added", accepted.size());
        res.addProperty("queueSize", getQueueSize());
        return res;
    }

    private JsonObject rejected(String reason) {
        JsonObject out = new JsonObject(); out.addProperty("ok", false); out.addProperty("error", reason); return out;
    }

    private boolean mayMutate(World world) {
        return world != null && NativePolicy.writable(plugin.getConfig().getBoolean("allow-world-mutations", false),
            plugin.getConfig().getString("mutation-world", ""), world.getName());
    }

    private void addLog(String msg) {
        synchronized (recentLogs) {
            JsonObject obj = new JsonObject();
            obj.addProperty("ts", System.currentTimeMillis());
            obj.addProperty("text", msg);
            recentLogs.addLast(obj);
            while (recentLogs.size() > 30) recentLogs.removeFirst();
        }
    }

    private World getWorld() {
        World w = Bukkit.getWorld(worldName);
        if (w == null && !Bukkit.getWorlds().isEmpty()) {
            w = Bukkit.getWorlds().get(0);
            worldName = w.getName();
        }
        return w;
    }

    private void ensureAvatar() {
        World w = getWorld();
        if (w == null) return;

        // Clean up any leftover dafeiyu native stands in loaded chunks
        for (Entity e : w.getEntities()) {
            if (e instanceof ArmorStand as && as.getScoreboardTags().contains("dafeiyu_native_agent")) {
                if (avatarUuid != null && e.getUniqueId().equals(avatarUuid) && !e.isDead()) {
                    avatar = as;
                } else {
                    e.remove();
                }
            }
        }

        if (avatar == null || avatar.isDead() || !avatar.isValid()) {
            Location spawnLoc = new Location(w, x, y, z, yaw, pitch);
            if (!spawnLoc.getChunk().isLoaded()) spawnLoc.getChunk().load();
            avatar = (ArmorStand) w.spawnEntity(spawnLoc, EntityType.ARMOR_STAND);
            avatar.addScoreboardTag("dafeiyu_native_agent");
            avatar.setArms(true);
            avatar.setBasePlate(false);
            avatar.setGravity(false);
            avatar.setInvulnerable(true);
            avatar.setCanPickupItems(false);
            avatar.setPersistent(false);
            avatar.customName(Component.text("§b§ldafeiyu §7[Native]"));
            avatar.setCustomNameVisible(true);
            equipAvatarOutfit();
            avatarUuid = avatar.getUniqueId();
            addLog("Native avatar spawned at " + fmtPos());
        }
    }

    private void equipAvatarOutfit() {
        if (avatar == null) return;
        EntityEquipment eq = avatar.getEquipment();
        if (eq == null) return;

        // Real dafeiyu_maid skin player head
        ItemStack head = new ItemStack(Material.PLAYER_HEAD);
        if (head.getItemMeta() instanceof SkullMeta sm) {
            try {
                PlayerProfile profile = Bukkit.createProfile(UUID.fromString("9bced328-74bd-375a-b78d-529de304dcc2"), "dafeiyu");
                PlayerTextures tex = profile.getTextures();
                tex.setSkin(URI.create(SKIN_URL).toURL());
                profile.setTextures(tex);
                sm.setPlayerProfile(profile);
            } catch (Exception ignored) {
            }
            head.setItemMeta(sm);
        }
        eq.setHelmet(head);

        // DaFeiYu-Blue outfit (or iron armor if crafted in survival)
        eq.setChestplate(invCount("iron_chestplate") > 0 ? new ItemStack(Material.IRON_CHESTPLATE) : dyedLeather(Material.LEATHER_CHESTPLATE, 0x58, 0x68, 0xA8));
        eq.setLeggings(invCount("iron_leggings") > 0 ? new ItemStack(Material.IRON_LEGGINGS) : dyedLeather(Material.LEATHER_LEGGINGS, 0x40, 0x50, 0x80));
        eq.setBoots(invCount("iron_boots") > 0 ? new ItemStack(Material.IRON_BOOTS) : dyedLeather(Material.LEATHER_BOOTS, 0x38, 0x48, 0x78));
        updateHeldItemVisual();
    }

    private ItemStack dyedLeather(Material mat, int r, int g, int b) {
        ItemStack is = new ItemStack(mat);
        if (is.getItemMeta() instanceof LeatherArmorMeta lm) {
            lm.setColor(Color.fromRGB(r, g, b));
            is.setItemMeta(lm);
        }
        return is;
    }

    private void updateHeldItemVisual() {
        if (avatar == null || avatar.getEquipment() == null) return;
        Material m = resolveMaterial(heldItemName);
        if (m == null || !m.isItem()) {
            // Pick best tool from inventory
            for (String cand : List.of("iron_pickaxe", "stone_pickaxe", "wooden_pickaxe", "iron_axe", "stone_axe", "wooden_axe", "iron_sword", "stone_sword", "wheat_seeds", "oak_sapling")) {
                if (invCount(cand) > 0) {
                    m = resolveMaterial(cand);
                    heldItemName = cand;
                    break;
                }
            }
        }
        avatar.getEquipment().setItemInMainHand(m != null && m.isItem() ? new ItemStack(m) : new ItemStack(Material.AIR));
    }

    // ==================== 20 TPS MAIN LOOP ====================
    public void tick() {
        tickCount++;
        World w = getWorld();
        if (w == null) return;
        if (avatar == null || avatar.isDead() || !avatar.isValid()) {
            if (tickCount % 40 == 0) ensureAvatar();
            return;
        }

        // Keep chunk loaded around dafeiyu
        Location curLoc = new Location(w, x, y, z, yaw, pitch);
        if (!curLoc.getChunk().isLoaded()) curLoc.getChunk().load();

        // 1. Auto-pickup nearby dropped items (pure survival!)
        if (tickCount % 5 == 0 && mayMutate(w)) pickupNearbyItems(w);

        // 2. Survival hunger & regen
        if (tickCount % 200 == 0 && food > 0 && Math.random() < 0.25) {
            food = Math.max(0, food - 1);
        }
        if (tickCount % 60 == 0 && food >= 18 && health < 20.0) {
            health = Math.min(20.0, health + 1.0);
        }
        if (health < 16.0 || food < 15) {
            tryAutoEat();
        }

        // 3. 20 TPS Hostile Mob Evade Reflex (highest priority!)
        Monster threat = findNearestThreat(w, 5.5);
        if (threat != null) {
            double dist = threat.getLocation().distance(curLoc);
            if (dist < 1.9 && tickCount - lastHurtTick >= 20) {
                lastHurtTick = tickCount;
                health = Math.max(0.0, health - 3.0);
                w.playSound(curLoc, Sound.ENTITY_PLAYER_HURT, 0.9f, 1.0f);
                w.spawnParticle(Particle.DAMAGE_INDICATOR, curLoc.clone().add(0, 1.2, 0), 5, 0.3, 0.3, 0.3, 0.05);
                addLog("Hurt by " + threat.getType().name().toLowerCase() + " HP=" + health);
                if (health <= 0.0) {
                    handleDeath(w);
                    return;
                }
            }
            // Evade opposite vector
            double ex = x - threat.getLocation().getX();
            double ez = z - threat.getLocation().getZ();
            double elen = Math.hypot(ex, ez);
            if (elen < 0.01) { ex = 1; ez = 0; elen = 1; }
            double tx = x + (ex / elen) * 4.0;
            double tz = z + (ez / elen) * 4.0;
            activeStatus = "reflex_evade_" + threat.getType().name().toLowerCase();
            stepTowards(w, tx, tz, 0.275);
            animateWalk(true);
            syncAvatarPose(w);
            if (tickCount % 4 == 0) captureSnapshotAndState();
            return;
        }

        // 4. Process Active Intent or Dequeue Next
        if (activeIntent == null) {
            activeIntent = intentQueue.poll();
            if (activeIntent != null) {
                lastResult = "result_unreported";
                activeIntentStartTick = tickCount;
                miningTargetBlock = null;
                mineTicksRemaining = 0;
            }
        }

        if (activeIntent != null) {
            boolean done = tickActiveIntent(w, activeIntent);
            if (done) {
                if (activeIntent.has("_batchId")) {
                    JsonObject event = new JsonObject();
                    event.addProperty("type", "action_result");
                    event.add("batchId", activeIntent.get("_batchId"));
                    event.add("index", activeIntent.get("_index"));
                    event.add("op", activeIntent.get("op"));
                    event.addProperty("result", lastResult); // may be timeout or rejection, not necessarily success
                    event.addProperty("tick", tickCount);
                    sseBroadcaster.accept(gson.toJson(event));
                }
                activeIntent = null;
                lastActionEndTick = tickCount;
                if (intentQueue.isEmpty()) {
                    JsonObject ev = new JsonObject();
                    ev.addProperty("type", "queue_empty");
                    ev.addProperty("lastResult", lastResult);
                    sseBroadcaster.accept(gson.toJson(ev));
                }
            }
        } else {
            // 5. Cute Idle & Zero-Gap Micro-Fallback
            tickIdleAndFallback(w);
        }

        // Gravity / ground snap
        applyVerticalPhysics(w);
        syncAvatarPose(w);

        // Snapshot at 5 Hz (every 4 ticks) for /state, /fpv.png, /map.png
        if (tickCount % 4 == 0) {
            captureSnapshotAndState();
        }
        // Persist state every 15s
        if (tickCount - lastSaveTick >= 300) {
            saveState();
            lastSaveTick = tickCount;
        }
    }

    private void handleDeath(World w) {
        addLog("Respawned at base after HP hit 0");
        broadcastChat("哎呀被怪打倒了，先回基地重整一下！");
        health = 20.0;
        food = 20;
        x = BASE_X;
        y = BASE_Y;
        z = BASE_Z;
        intentQueue.clear();
        activeIntent = null;
        syncAvatarPose(w);
        saveState();
    }

    private void pickupNearbyItems(World w) {
        Location loc = new Location(w, x, y + 0.5, z);
        for (Entity e : w.getNearbyEntities(loc, 2.5, 2.0, 2.5)) {
            if (e instanceof Item item && !item.isDead() && item.getPickupDelay() <= 0) {
                ItemStack st = item.getItemStack();
                if (st.getAmount() > 0) {
                    String key = st.getType().name().toLowerCase(Locale.ROOT);
                    addInv(key, st.getAmount());
                    item.remove();
                    w.playSound(loc, Sound.ENTITY_ITEM_PICKUP, 0.5f, 1.3f);
                    addLog("Picked up " + st.getAmount() + "x " + key);
                }
            }
        }
    }

    private Monster findNearestThreat(World w, double radius) {
        Location loc = new Location(w, x, y, z);
        Monster best = null;
        double bestD = radius;
        for (Entity e : w.getNearbyEntities(loc, radius, 4.0, radius)) {
            if (e instanceof Monster m && !m.isDead()) {
                double d = m.getLocation().distance(loc);
                if (d < bestD) {
                    bestD = d;
                    best = m;
                }
            }
        }
        return best;
    }

    private void tickIdleAndFallback(World w) {
        // Look at nearest player within 7 blocks & cute crouch-greet occasionally
        Player nearP = findNearestPlayer(w, 7.0);
        if (nearP != null) {
            faceLocation(nearP.getEyeLocation());
            activeStatus = "idle_watch_" + nearP.getName();
            double breath = Math.sin(tickCount * 0.12) * 0.08;
            avatar.setHeadPose(new EulerAngle(Math.toRadians(pitch), 0, breath));
            if (tickCount - lastGreetTick > 240 && nearP.getLocation().distance(new Location(w, x, y, z)) < 5.0) {
                lastGreetTick = tickCount;
                avatar.setRightArmPose(new EulerAngle(-1.9, 0.2, 0.2));
                w.spawnParticle(Particle.HEART, new Location(w, x, y + 2.1, z), 2, 0.2, 0.1, 0.2, 0.01);
            } else {
                animateIdle();
            }
        } else {
            activeStatus = "idle";
            animateIdle();
        }

        // Zero-gap survival micro-fallback if idle > 5s (100 ticks)
        if (mayMutate(w) && tickCount - lastActionEndTick > 100 && tickCount - lastFallbackTick > 160) {
            lastFallbackTick = tickCount;
            // 1) Nearest dropped item within 10 blocks
            Item nearItem = findNearestItem(w, 10.0);
            if (nearItem != null) {
                JsonObject it = new JsonObject();
                it.addProperty("op", "walk_to");
                it.addProperty("x", nearItem.getLocation().getX());
                it.addProperty("y", nearItem.getLocation().getY());
                it.addProperty("z", nearItem.getLocation().getZ());
                it.addProperty("radius", 1.2);
                intentQueue.add(it);
                return;
            }
            // 2) Mature crop within 12 blocks
            Block crop = findMatureCrop(w, 12);
            if (crop != null) {
                JsonObject it = new JsonObject();
                it.addProperty("op", "farm_harvest_replant");
                it.addProperty("radius", 12);
                intentQueue.add(it);
                return;
            }
            // 3) Gentle patrol near base so never frozen
            double angle = Math.random() * Math.PI * 2;
            double dist = 2.5 + Math.random() * 4.5;
            JsonObject it = new JsonObject();
            it.addProperty("op", "walk_to");
            it.addProperty("x", BASE_X + Math.cos(angle) * dist);
            it.addProperty("y", BASE_Y);
            it.addProperty("z", BASE_Z + Math.sin(angle) * dist);
            it.addProperty("radius", 1.2);
            intentQueue.add(it);
        }
    }

    // ==================== INTENT EXECUTOR ====================
    private boolean tickActiveIntent(World w, JsonObject intent) {
        String op = str(intent, "op", "").toLowerCase(Locale.ROOT);
        long elapsed = tickCount - activeIntentStartTick;

        if (NativePolicy.MUTATING.contains(op) && !mayMutate(w)) { lastResult = "world_read_only"; return true; }
        switch (op) {
            case "walk_to" -> {
                double tx = intent.has("x") ? intent.get("x").getAsDouble() : x + dbl(intent, "dx", 0);
                double tz = intent.has("z") ? intent.get("z").getAsDouble() : z + dbl(intent, "dz", 0);
                double radius = dbl(intent, "radius", 1.2);
                double dist = Math.hypot(tx - x, tz - z);
                activeStatus = String.format("walk_to(%.0f,%.0f)", tx, tz);
                if (dist <= radius || elapsed > 260) {
                    lastResult = dist <= radius ? "arrived" : "walk_timeout";
                    return true;
                }
                stepTowards(w, tx, tz, 0.215);
                animateWalk(false);
                return false;
            }
            case "follow_player" -> {
                String name = str(intent, "name", "");
                double distGoal = dbl(intent, "distance", 2.5);
                int maxTicks = (int) (dbl(intent, "duration_sec", 6.0) * 20);
                Player p = name.isEmpty() ? findNearestPlayer(w, 24.0) : Bukkit.getPlayerExact(name);
                boolean online = p != null && p.isOnline();
                boolean sameWorld = online && w.equals(p.getWorld());
                double d = sameWorld ? p.getLocation().distance(new Location(w, x, y, z)) : Double.POSITIVE_INFINITY;
                String end = NativePolicy.followEnd(online, sameWorld, d, distGoal, elapsed > maxTicks);
                if (end != null) { lastResult = end; return true; }
                activeStatus = "follow_" + p.getName();
                if (d > distGoal) {
                    stepTowards(w, p.getLocation().getX(), p.getLocation().getZ(), 0.23);
                    animateWalk(false);
                } else {
                    faceLocation(p.getEyeLocation());
                    animateIdle();
                }
                return false;
            }
            case "look_at" -> {
                if (intent.has("player")) {
                    Player p = Bukkit.getPlayerExact(str(intent, "player", ""));
                    if (p == null || !p.isOnline() || !w.equals(p.getWorld())) { lastResult = "look_target_unavailable"; return true; }
                    faceLocation(p.getEyeLocation());
                } else {
                    faceLocation(new Location(w, dbl(intent, "x", x), dbl(intent, "y", y + 1.5), dbl(intent, "z", z)));
                }
                lastResult = "looked";
                return true;
            }
            case "mine_block" -> {
                if (miningTargetBlock == null) {
                    if (intent.has("x") && intent.has("y") && intent.has("z")) {
                        miningTargetBlock = w.getBlockAt(intent.get("x").getAsInt(), intent.get("y").getAsInt(), intent.get("z").getAsInt());
                    } else {
                        String btype = str(intent, "block_type", "oak_log").toLowerCase(Locale.ROOT);
                        int rad = (int) dbl(intent, "radius", 16);
                        miningTargetBlock = findNearestBlock(w, btype, rad);
                    }
                    if (miningTargetBlock == null || miningTargetBlock.getType().isAir()) {
                        lastResult = "block_not_found";
                        return true;
                    }
                    mineTicksRemaining = calcMineTicks(miningTargetBlock.getType());
                }
                Location bCenter = miningTargetBlock.getLocation().add(0.5, 0.5, 0.5);
                double dist = bCenter.distance(new Location(w, x, y + 1.0, z));
                activeStatus = "mine_" + miningTargetBlock.getType().name().toLowerCase();
                if (dist > 4.2) {
                    if (elapsed > 240) {
                        lastResult = "mine_unreachable";
                        miningTargetBlock = null;
                        return true;
                    }
                    stepTowards(w, bCenter.getX(), bCenter.getZ(), 0.215);
                    animateWalk(false);
                    return false;
                }
                // Within reach: face and mine over realistic survival ticks
                faceLocation(bCenter);
                animateMine();
                if (tickCount % 4 == 0) {
                    w.spawnParticle(Particle.BLOCK, bCenter, 6, 0.25, 0.25, 0.25, miningTargetBlock.getBlockData());
                    w.playSound(bCenter, Sound.BLOCK_WOOD_HIT, 0.4f, 1.0f);
                }
                mineTicksRemaining--;
                if (mineTicksRemaining <= 0) {
                    Material mat = miningTargetBlock.getType();
                    if (!mat.isAir() && mat != Material.BEDROCK && mat != Material.WATER && mat != Material.LAVA) {
                        Collection<ItemStack> drops = miningTargetBlock.getDrops(bestToolFor(mat));
                        miningTargetBlock.setType(Material.AIR, true);
                        w.playSound(bCenter, Sound.BLOCK_STONE_BREAK, 0.7f, 1.0f);
                        for (ItemStack d : drops) {
                            if (d.getAmount() > 0) {
                                addInv(d.getType().name().toLowerCase(Locale.ROOT), d.getAmount());
                            }
                        }
                        totalMined++;
                        lastResult = "mined_" + mat.name().toLowerCase();
                        addLog("Mined " + mat.name().toLowerCase() + " at " + miningTargetBlock.getX() + "," + miningTargetBlock.getY() + "," + miningTargetBlock.getZ());
                    }
                    miningTargetBlock = null;
                    return true;
                }
                return false;
            }
            case "place_block" -> {
                String item = str(intent, "item", "").toLowerCase(Locale.ROOT);
                Material mat = resolveMaterial(item);
                if (mat == null || !mat.isBlock() || invCount(item) <= 0) {
                    lastResult = "place_missing_item:" + item;
                    return true;
                }
                int bx = intent.has("x") ? intent.get("x").getAsInt() : (int) Math.floor(x + 1);
                int by = intent.has("y") ? intent.get("y").getAsInt() : (int) Math.floor(y);
                int bz = intent.has("z") ? intent.get("z").getAsInt() : (int) Math.floor(z);
                Location target = new Location(w, bx + 0.5, by + 0.5, bz + 0.5);
                if (target.distance(new Location(w, x, y + 1.0, z)) > 4.5) {
                    if (elapsed >= 160) { lastResult = "place_unreachable"; return true; }
                    stepTowards(w, target.getX(), target.getZ(), 0.215);
                    animateWalk(false);
                    return false;
                }
                Block blk = w.getBlockAt(bx, by, bz);
                if (blk.getType().isAir() || blk.isReplaceable()) {
                    consumeInv(item, 1);
                    blk.setType(mat, true);
                    heldItemName = item;
                    updateHeldItemVisual();
                    faceLocation(target);
                    w.playSound(target, Sound.BLOCK_WOOD_PLACE, 0.7f, 1.0f);
                    totalPlaced++;
                    lastResult = "placed_" + item;
                    addLog("Placed " + item + " at " + bx + "," + by + "," + bz);
                } else {
                    lastResult = "place_blocked";
                }
                return true;
            }
            case "craft" -> {
                String item = str(intent, "item", "").toLowerCase(Locale.ROOT);
                int count = Math.max(1, (int) dbl(intent, "count", 1));
                boolean ok = performSurvivalCraft(w, item, count);
                lastResult = ok ? ("crafted_" + count + "x_" + item) : ("craft_failed_" + item);
                if (ok) {
                    totalCrafted += count;
                    heldItemName = item;
                    equipAvatarOutfit();
                    addLog("Crafted " + count + "x " + item);
                }
                return true;
            }
            case "farm_harvest_replant" -> {
                int rad = (int) dbl(intent, "radius", 14);
                Block crop = findMatureCrop(w, rad);
                if (crop == null) {
                    lastResult = "no_mature_crop";
                    return true;
                }
                Location cLoc = crop.getLocation().add(0.5, 0.5, 0.5);
                activeStatus = "farm_" + crop.getType().name().toLowerCase();
                if (cLoc.distance(new Location(w, x, y + 1.0, z)) > 4.0) {
                    if (elapsed > 200) { lastResult = "farm_unreachable"; return true; }
                    stepTowards(w, cLoc.getX(), cLoc.getZ(), 0.215);
                    animateWalk(false);
                    return false;
                }
                faceLocation(cLoc);
                Material cropType = crop.getType();
                for (ItemStack d : crop.getDrops()) {
                    addInv(d.getType().name().toLowerCase(Locale.ROOT), d.getAmount());
                }
                // Replant immediately if we have seeds
                String seedKey = switch (cropType) {
                    case WHEAT -> "wheat_seeds";
                    case CARROTS -> "carrot";
                    case POTATOES -> "potato";
                    case BEETROOTS -> "beetroot_seeds";
                    default -> "";
                };
                if (!seedKey.isEmpty() && invCount(seedKey) > 0) {
                    consumeInv(seedKey, 1);
                    crop.setType(cropType, true);
                    if (crop.getBlockData() instanceof Ageable ag) {
                        ag.setAge(0);
                        crop.setBlockData(ag, true);
                    }
                    lastResult = "harvested_and_replanted_" + cropType.name().toLowerCase();
                } else {
                    crop.setType(Material.AIR, true);
                    lastResult = "harvested_" + cropType.name().toLowerCase();
                }
                w.playSound(cLoc, Sound.BLOCK_CROP_BREAK, 0.8f, 1.0f);
                addLog(lastResult);
                return true;
            }
            case "plant_sapling" -> {
                String sap = "";
                for (String s : List.of("oak_sapling", "birch_sapling", "spruce_sapling", "jungle_sapling", "acacia_sapling", "dark_oak_sapling")) {
                    if (invCount(s) > 0) { sap = s; break; }
                }
                if (sap.isEmpty()) {
                    lastResult = "no_sapling_in_inv";
                    return true;
                }
                int bx = (int) Math.floor(x);
                int by = (int) Math.floor(y);
                int bz = (int) Math.floor(z);
                for (int dx = -2; dx <= 2; dx++) {
                    for (int dz = -2; dz <= 2; dz++) {
                        Block b = w.getBlockAt(bx + dx, by, bz + dz);
                        Block below = w.getBlockAt(bx + dx, by - 1, bz + dz);
                        if (b.getType().isAir() && (below.getType() == Material.GRASS_BLOCK || below.getType() == Material.DIRT)) {
                            Material m = resolveMaterial(sap);
                            if (m != null) {
                                consumeInv(sap, 1);
                                b.setType(m, true);
                                w.playSound(b.getLocation(), Sound.BLOCK_GRASS_PLACE, 0.8f, 1.0f);
                                lastResult = "planted_" + sap;
                                addLog("Planted " + sap + " at " + b.getX() + "," + b.getY() + "," + b.getZ());
                                return true;
                            }
                        }
                    }
                }
                lastResult = "no_soil_for_sapling";
                return true;
            }
            case "chest_store", "chest_take" -> {
                int bx = intent.has("x") ? intent.get("x").getAsInt() : -321;
                int by = intent.has("y") ? intent.get("y").getAsInt() : 64;
                int bz = intent.has("z") ? intent.get("z").getAsInt() : 128;
                Block blk = w.getBlockAt(bx, by, bz);
                if (!(blk.getState() instanceof Container cont)) {
                    lastResult = "not_a_container";
                    return true;
                }
                Location cLoc = blk.getLocation().add(0.5, 0.5, 0.5);
                if (cLoc.distance(new Location(w, x, y + 1.0, z)) > 4.5) {
                    if (elapsed >= 200) { lastResult = "chest_unreachable"; return true; }
                    stepTowards(w, cLoc.getX(), cLoc.getZ(), 0.215);
                    animateWalk(false);
                    return false;
                }
                String item = str(intent, "item", "").toLowerCase(Locale.ROOT);
                int count = Math.max(1, (int) dbl(intent, "count", 1));
                Material m = resolveMaterial(item);
                if (m == null || !m.isItem()) {
                    lastResult = "invalid_item:" + item;
                    return true;
                }
                Inventory cinv = cont.getInventory();
                if (op.equals("chest_store")) {
                    int have = invCount(item);
                    int amt = Math.min(have, count);
                    if (amt <= 0) { lastResult = "nothing_to_store"; return true; }
                    Map<Integer, ItemStack> left = cinv.addItem(new ItemStack(m, amt));
                    int leftover = left.values().stream().mapToInt(ItemStack::getAmount).sum();
                    int moved = amt - leftover;
                    if (moved > 0) consumeInv(item, moved);
                    lastResult = "stored_" + moved + "x_" + item;
                } else {
                    int taken = 0;
                    for (int i = 0; i < cinv.getSize() && taken < count; i++) {
                        ItemStack st = cinv.getItem(i);
                        if (st != null && st.getType() == m) {
                            int take = Math.min(count - taken, st.getAmount());
                            st.setAmount(st.getAmount() - take);
                            if (st.getAmount() <= 0) cinv.setItem(i, null);
                            taken += take;
                        }
                    }
                    if (taken > 0) addInv(item, taken);
                    lastResult = "took_" + taken + "x_" + item;
                }
                w.playSound(cLoc, Sound.BLOCK_CHEST_OPEN, 0.6f, 1.0f);
                addLog(lastResult);
                return true;
            }
            case "eat" -> {
                boolean ok = tryAutoEat();
                lastResult = ok ? "ate_food" : "no_food";
                return true;
            }
            case "chat" -> {
                String msg = str(intent, "message", "").trim();
                if (!msg.isEmpty()) {
                    broadcastChat(msg);
                    lastResult = "chatted";
                }
                return true;
            }
            case "emote" -> {
                String kind = str(intent, "type", "wave");
                activeStatus = "emote_" + kind;
                if (elapsed == 0) {
                    if (kind.equals("jump_happy")) {
                        y += 0.45;
                        w.spawnParticle(Particle.HAPPY_VILLAGER, new Location(w, x, y + 1.8, z), 6, 0.3, 0.3, 0.3, 0.02);
                    } else if (kind.equals("wave")) {
                        w.spawnParticle(Particle.HEART, new Location(w, x, y + 2.0, z), 3, 0.2, 0.2, 0.2, 0.02);
                    }
                }
                if (kind.equals("wave")) {
                    avatar.setRightArmPose(new EulerAngle(-2.1 + Math.sin(elapsed * 0.6) * 0.4, 0.2, 0.25));
                } else if (kind.equals("crouch_greet")) {
                    avatar.setBodyPose(new EulerAngle(0.35, 0, 0));
                } else if (kind.equals("spin_look")) {
                    yaw = (yaw + 18f) % 360f;
                }
                if (elapsed >= 24) {
                    avatar.setBodyPose(EulerAngle.ZERO);
                    lastResult = "emoted_" + kind;
                    return true;
                }
                return false;
            }
            case "wait" -> {
                int maxT = (int) (dbl(intent, "seconds", 1.5) * 20);
                activeStatus = "wait";
                animateIdle();
                if (elapsed >= maxT) { lastResult = "waited"; return true; }
                return false;
            }
            default -> {
                lastResult = "unknown_op:" + op;
                return true;
            }
        }
    }

    // ==================== SURVIVAL CRAFTING TABLE ====================
    private boolean performSurvivalCraft(World w, String item, int count) {
        for (int i = 0; i < count; i++) {
            boolean one = switch (item) {
                case "oak_planks" -> craftRecipe(Map.of("oak_log", 1), "oak_planks", 4);
                case "birch_planks" -> craftRecipe(Map.of("birch_log", 1), "birch_planks", 4);
                case "spruce_planks" -> craftRecipe(Map.of("spruce_log", 1), "spruce_planks", 4);
                case "stick" -> craftAnyPlanks(2, "stick", 4);
                case "crafting_table" -> craftAnyPlanks(4, "crafting_table", 1);
                case "torch" -> craftRecipe(Map.of("coal", 1, "stick", 1), "torch", 4) || craftRecipe(Map.of("charcoal", 1, "stick", 1), "torch", 4);
                case "chest" -> hasCraftingTableNearby(w) && craftAnyPlanks(8, "chest", 1);
                case "furnace" -> hasCraftingTableNearby(w) && craftRecipe(Map.of("cobblestone", 8), "furnace", 1);
                case "wooden_pickaxe" -> hasCraftingTableNearby(w) && craftToolWithPlanks(3, 2, "wooden_pickaxe");
                case "wooden_axe" -> hasCraftingTableNearby(w) && craftToolWithPlanks(3, 2, "wooden_axe");
                case "wooden_shovel" -> hasCraftingTableNearby(w) && craftToolWithPlanks(1, 2, "wooden_shovel");
                case "wooden_hoe" -> hasCraftingTableNearby(w) && craftToolWithPlanks(2, 2, "wooden_hoe");
                case "stone_pickaxe" -> hasCraftingTableNearby(w) && craftRecipe(Map.of("cobblestone", 3, "stick", 2), "stone_pickaxe", 1);
                case "stone_axe" -> hasCraftingTableNearby(w) && craftRecipe(Map.of("cobblestone", 3, "stick", 2), "stone_axe", 1);
                case "stone_sword" -> hasCraftingTableNearby(w) && craftRecipe(Map.of("cobblestone", 2, "stick", 1), "stone_sword", 1);
                case "stone_hoe" -> hasCraftingTableNearby(w) && craftRecipe(Map.of("cobblestone", 2, "stick", 2), "stone_hoe", 1);
                case "iron_pickaxe" -> hasCraftingTableNearby(w) && craftRecipe(Map.of("iron_ingot", 3, "stick", 2), "iron_pickaxe", 1);
                case "iron_axe" -> hasCraftingTableNearby(w) && craftRecipe(Map.of("iron_ingot", 3, "stick", 2), "iron_axe", 1);
                case "iron_sword" -> hasCraftingTableNearby(w) && craftRecipe(Map.of("iron_ingot", 2, "stick", 1), "iron_sword", 1);
                case "bread" -> hasCraftingTableNearby(w) && craftRecipe(Map.of("wheat", 3), "bread", 1);
                default -> false;
            };
            if (!one) return i > 0;
        }
        return true;
    }

    private boolean craftRecipe(Map<String, Integer> inputs, String outItem, int outAmt) {
        for (var e : inputs.entrySet()) {
            if (invCount(e.getKey()) < e.getValue()) return false;
        }
        for (var e : inputs.entrySet()) consumeInv(e.getKey(), e.getValue());
        addInv(outItem, outAmt);
        return true;
    }

    private boolean craftAnyPlanks(int needed, String outItem, int outAmt) {
        for (String p : List.of("oak_planks", "birch_planks", "spruce_planks", "jungle_planks", "acacia_planks", "dark_oak_planks")) {
            if (invCount(p) >= needed) {
                consumeInv(p, needed);
                addInv(outItem, outAmt);
                return true;
            }
        }
        return false;
    }

    private boolean craftToolWithPlanks(int planksNeed, int sticksNeed, String outItem) {
        if (invCount("stick") < sticksNeed) return false;
        for (String p : List.of("oak_planks", "birch_planks", "spruce_planks")) {
            if (invCount(p) >= planksNeed) {
                consumeInv(p, planksNeed);
                consumeInv("stick", sticksNeed);
                addInv(outItem, 1);
                return true;
            }
        }
        return false;
    }

    private boolean hasCraftingTableNearby(World w) {
        return findNearestBlock(w, "crafting_table", 8) != null;
    }

    private boolean tryAutoEat() {
        Map<String, Integer> foods = Map.of(
                "cooked_beef", 8, "cooked_porkchop", 8, "bread", 5,
                "baked_potato", 5, "cooked_chicken", 6, "apple", 4, "carrot", 3, "sweet_berries", 2
        );
        for (var e : foods.entrySet()) {
            if (invCount(e.getKey()) > 0) {
                consumeInv(e.getKey(), 1);
                food = Math.min(20, food + e.getValue());
                health = Math.min(20.0, health + 2.0);
                World w = getWorld();
                if (w != null) w.playSound(new Location(w, x, y + 1.4, z), Sound.ENTITY_GENERIC_EAT, 0.8f, 1.0f);
                addLog("Ate " + e.getKey() + " (food=" + food + ")");
                return true;
            }
        }
        return false;
    }

    // ==================== MOVEMENT & PHYSICS ====================
    private void stepTowards(World w, double tx, double tz, double speed) {
        double dx = tx - x;
        double dz = tz - z;
        double dist = Math.hypot(dx, dz);
        if (dist < 0.05) return;

        double step = Math.min(speed, dist);
        double vx = (dx / dist) * step;
        double vz = (dz / dist) * step;

        // Facing yaw
        yaw = (float) Math.toDegrees(Math.atan2(-vx, vz));
        pitch = 0f;

        double nx = x + vx;
        double nz = z + vz;

        if (canStandAt(w, nx, y, nz)) {
            x = nx;
            z = nz;
            totalWalked += step;
        } else if (canStandAt(w, nx, y + 1.0, nz)) {
            // 1-block step up!
            x = nx;
            y = Math.floor(y) + 1.0;
            z = nz;
            totalWalked += step;
        } else {
            // Try simple side-step around obstacle
            double sx = x - vz;
            double sz = z + vx;
            if (canStandAt(w, sx, y, sz)) {
                x = sx;
                z = sz;
                totalWalked += step;
            }
        }
    }

    private boolean canStandAt(World w, double tx, double ty, double tz) {
        int bx = (int) Math.floor(tx);
        int by = (int) Math.floor(ty);
        int bz = (int) Math.floor(tz);
        Material feet = w.getBlockAt(bx, by, bz).getType();
        Material head = w.getBlockAt(bx, by + 1, bz).getType();
        return !feet.isSolid() && !head.isSolid() && feet != Material.LAVA;
    }

    private void applyVerticalPhysics(World w) {
        int bx = (int) Math.floor(x);
        int bz = (int) Math.floor(z);
        int by = (int) Math.floor(y - 0.05);
        Material below = w.getBlockAt(bx, by, bz).getType();
        Material feet = w.getBlockAt(bx, (int) Math.floor(y), bz).getType();
        if (feet == Material.WATER) {
            y += 0.08;
        } else if (!below.isSolid() && below != Material.WATER) {
            y -= 0.35;
            if (y < w.getMinHeight() + 2) {
                x = BASE_X;
                y = BASE_Y;
                z = BASE_Z;
            }
        } else if (below.isSolid() && y > by + 1.0 && y - (by + 1.0) < 0.4) {
            y = by + 1.0;
        }
    }

    private void faceLocation(Location target) {
        double dx = target.getX() - x;
        double dy = target.getY() - (y + 1.62);
        double dz = target.getZ() - z;
        double horiz = Math.hypot(dx, dz);
        yaw = (float) Math.toDegrees(Math.atan2(-dx, dz));
        pitch = (float) Math.max(-75, Math.min(75, Math.toDegrees(-Math.atan2(dy, Math.max(0.001, horiz)))));
    }

    private void animateWalk(boolean sprint) {
        walkPhase += sprint ? 0.55 : 0.38;
        double swing = Math.sin(walkPhase) * (sprint ? 0.85 : 0.55);
        avatar.setLeftLegPose(new EulerAngle(swing, 0, 0));
        avatar.setRightLegPose(new EulerAngle(-swing, 0, 0));
        avatar.setLeftArmPose(new EulerAngle(-swing * 0.7, 0, -0.08));
        avatar.setRightArmPose(new EulerAngle(swing * 0.7, 0, 0.08));
        avatar.setHeadPose(new EulerAngle(Math.toRadians(pitch), 0, 0));
    }

    private void animateMine() {
        double swing = -1.2 + Math.sin(tickCount * 0.85) * 0.65;
        avatar.setRightArmPose(new EulerAngle(swing, -0.15, 0.1));
        avatar.setLeftArmPose(new EulerAngle(-0.2, 0, -0.1));
        avatar.setLeftLegPose(EulerAngle.ZERO);
        avatar.setRightLegPose(EulerAngle.ZERO);
        avatar.setHeadPose(new EulerAngle(Math.toRadians(pitch), 0, 0));
    }

    private void animateIdle() {
        double b = Math.sin(tickCount * 0.08) * 0.05;
        avatar.setLeftLegPose(EulerAngle.ZERO);
        avatar.setRightLegPose(EulerAngle.ZERO);
        avatar.setLeftArmPose(new EulerAngle(b, 0, -0.07));
        avatar.setRightArmPose(new EulerAngle(-b, 0, 0.07));
        avatar.setHeadPose(new EulerAngle(Math.toRadians(pitch), 0, b * 0.8));
    }

    private void syncAvatarPose(World w) {
        avatar.teleport(new Location(w, x, y, z, yaw, pitch));
    }

    // ==================== WORLD QUERIES & SNAPSHOT ====================
    private Player findNearestPlayer(World w, double radius) {
        Location loc = new Location(w, x, y, z);
        Player best = null;
        double bestD = radius;
        for (Player p : w.getPlayers()) {
            double d = p.getLocation().distance(loc);
            if (d < bestD) { bestD = d; best = p; }
        }
        return best;
    }

    private Item findNearestItem(World w, double radius) {
        Location loc = new Location(w, x, y, z);
        Item best = null;
        double bestD = radius;
        for (Entity e : w.getNearbyEntities(loc, radius, 4.0, radius)) {
            if (e instanceof Item it && !it.isDead()) {
                double d = it.getLocation().distance(loc);
                if (d < bestD) { bestD = d; best = it; }
            }
        }
        return best;
    }

    private Block findMatureCrop(World w, int rad) {
        int ox = (int) Math.floor(x), oy = (int) Math.floor(y), oz = (int) Math.floor(z);
        Block best = null;
        double bestD = Double.MAX_VALUE;
        for (int dx = -rad; dx <= rad; dx++) {
            for (int dy = -3; dy <= 3; dy++) {
                for (int dz = -rad; dz <= rad; dz++) {
                    Block b = w.getBlockAt(ox + dx, oy + dy, oz + dz);
                    Material m = b.getType();
                    if ((m == Material.WHEAT || m == Material.CARROTS || m == Material.POTATOES || m == Material.BEETROOTS)
                            && b.getBlockData() instanceof Ageable ag && ag.getAge() >= ag.getMaximumAge()) {
                        double d = dx * dx + dy * dy + dz * dz;
                        if (d < bestD) { bestD = d; best = b; }
                    }
                }
            }
        }
        return best;
    }

    private Block findNearestBlock(World w, String nameFrag, int rad) {
        int ox = (int) Math.floor(x), oy = (int) Math.floor(y), oz = (int) Math.floor(z);
        String q = nameFrag.toUpperCase(Locale.ROOT);
        Block best = null;
        double bestD = Double.MAX_VALUE;
        for (int dx = -rad; dx <= rad; dx++) {
            for (int dy = -5; dy <= 7; dy++) {
                for (int dz = -rad; dz <= rad; dz++) {
                    Block b = w.getBlockAt(ox + dx, oy + dy, oz + dz);
                    String bn = b.getType().name();
                    if (bn.equals(q) || (q.equals("LOG") && bn.endsWith("_LOG")) || (q.contains("ORE") && bn.contains(q))) {
                        double d = dx * dx + dy * dy + dz * dz;
                        if (d < bestD) { bestD = d; best = b; }
                    }
                }
            }
        }
        return best;
    }

    private int calcMineTicks(Material mat) {
        String n = mat.name();
        if (n.contains("LEAVES") || n.contains("CROP") || n.contains("GRASS") || n.contains("DIRT") || n.contains("SAND")) return 8;
        if (n.contains("LOG") || n.contains("PLANKS")) return invCount("iron_axe") > 0 ? 10 : (invCount("stone_axe") > 0 ? 14 : 22);
        if (n.contains("STONE") || n.contains("ORE") || n.contains("COBBLE")) return invCount("iron_pickaxe") > 0 ? 12 : (invCount("stone_pickaxe") > 0 ? 18 : 28);
        return 16;
    }

    private ItemStack bestToolFor(Material mat) {
        String n = mat.name();
        if (n.contains("STONE") || n.contains("ORE") || n.contains("COBBLE")) {
            if (invCount("iron_pickaxe") > 0) return new ItemStack(Material.IRON_PICKAXE);
            if (invCount("stone_pickaxe") > 0) return new ItemStack(Material.STONE_PICKAXE);
            if (invCount("wooden_pickaxe") > 0) return new ItemStack(Material.WOODEN_PICKAXE);
        }
        if (n.contains("LOG") || n.contains("PLANKS")) {
            if (invCount("iron_axe") > 0) return new ItemStack(Material.IRON_AXE);
            if (invCount("stone_axe") > 0) return new ItemStack(Material.STONE_AXE);
        }
        return new ItemStack(Material.AIR);
    }

    private void captureSnapshotAndState() {
        World w = getWorld();
        if (w == null) return;
        int ox = (int) Math.floor(x);
        int oy = (int) Math.floor(y);
        int oz = (int) Math.floor(z);

        // 1. Voxel grid snapshot (41x25x41)
        byte[] voxels = new byte[VoxelRenderer.GX * VoxelRenderer.GY * VoxelRenderer.GZ];
        Map<String, List<int[]>> poiMap = new HashMap<>();
        for (int dx = 0; dx < VoxelRenderer.GX; dx++) {
            int wx = ox - VoxelRenderer.GRID_RX + dx;
            for (int dz = 0; dz < VoxelRenderer.GZ; dz++) {
                int wz = oz - VoxelRenderer.GRID_RZ + dz;
                for (int dy = 0; dy < VoxelRenderer.GY; dy++) {
                    int wy = oy - VoxelRenderer.GRID_RY + dy;
                    Material m = w.getBlockAt(wx, wy, wz).getType();
                    byte cls = VoxelRenderer.classify(m);
                    voxels[(dx * VoxelRenderer.GY + dy) * VoxelRenderer.GZ + dz] = cls;

                    // Track key nearby POIs within 14 blocks
                    if (Math.abs(dx - VoxelRenderer.GRID_RX) <= 14 && Math.abs(dz - VoxelRenderer.GRID_RZ) <= 14) {
                        if (cls == VoxelRenderer.MAT_CHEST || cls == VoxelRenderer.MAT_FURNACE || cls == VoxelRenderer.MAT_CRAFTING
                                || cls == VoxelRenderer.MAT_WOOD_LOG || cls == VoxelRenderer.MAT_ORE_IRON || cls == VoxelRenderer.MAT_ORE_COAL) {
                            String k = m.name().toLowerCase(Locale.ROOT);
                            poiMap.computeIfAbsent(k, _k -> new ArrayList<>());
                            List<int[]> list = poiMap.get(k);
                            if (list.size() < 4) list.add(new int[]{wx, wy, wz});
                        }
                    }
                }
            }
        }

        // 2. Nearby entities
        Location loc = new Location(w, x, y, z);
        List<VoxelRenderer.EntityBlip> blips = new ArrayList<>();
        JsonArray playersArr = new JsonArray();
        JsonArray mobsArr = new JsonArray();
        JsonArray itemsArr = new JsonArray();

        for (Entity e : w.getNearbyEntities(loc, 20.0, 10.0, 20.0)) {
            if (avatar != null && e.getUniqueId().equals(avatar.getUniqueId())) continue;
            double d = e.getLocation().distance(loc);
            if (e instanceof Player p) {
                blips.add(new VoxelRenderer.EntityBlip(p.getName(), "player", p.getLocation().getX(), p.getLocation().getY(), p.getLocation().getZ(), d));
                JsonObject po = new JsonObject();
                po.addProperty("name", p.getName());
                po.addProperty("dist", Math.round(d * 10.0) / 10.0);
                po.addProperty("x", Math.round(p.getLocation().getX()));
                po.addProperty("y", Math.round(p.getLocation().getY()));
                po.addProperty("z", Math.round(p.getLocation().getZ()));
                po.addProperty("held", p.getInventory().getItemInMainHand().getType().name().toLowerCase(Locale.ROOT));
                playersArr.add(po);
            } else if (e instanceof Monster m) {
                blips.add(new VoxelRenderer.EntityBlip(m.getType().name().toLowerCase(), "hostile", m.getLocation().getX(), m.getLocation().getY(), m.getLocation().getZ(), d));
                JsonObject mo = new JsonObject();
                mo.addProperty("type", m.getType().name().toLowerCase(Locale.ROOT));
                mo.addProperty("dist", Math.round(d * 10.0) / 10.0);
                mobsArr.add(mo);
            } else if (e instanceof Item it) {
                String iname = it.getItemStack().getType().name().toLowerCase(Locale.ROOT);
                blips.add(new VoxelRenderer.EntityBlip(iname, "item", it.getLocation().getX(), it.getLocation().getY(), it.getLocation().getZ(), d));
                JsonObject io = new JsonObject();
                io.addProperty("item", iname);
                io.addProperty("count", it.getItemStack().getAmount());
                io.addProperty("dist", Math.round(d * 10.0) / 10.0);
                itemsArr.add(io);
            } else if (e instanceof LivingEntity le && !(e instanceof ArmorStand)) {
                blips.add(new VoxelRenderer.EntityBlip(le.getType().name().toLowerCase(), "passive", le.getLocation().getX(), le.getLocation().getY(), le.getLocation().getZ(), d));
            }
        }
        blips.sort(Comparator.comparingDouble(b -> b.dist));

        latestSnapshot = new VoxelRenderer.WorldSnapshot(
                ox, oy, oz, x, y + 1.62, z, yaw, pitch,
                w.getTime(), health, food, activeStatus, voxels, Collections.unmodifiableList(blips)
        );

        // 3. Build rich JSON state
        JsonObject st = new JsonObject();
        st.addProperty("ok", true);
        st.addProperty("agent", "dafeiyu");
        st.addProperty("architecture", "paper-1.21.6-server-native");
        st.addProperty("world", worldName);
        st.addProperty("timeOfDay", w.getTime());
        st.addProperty("isDay", w.getTime() < 12300 || w.getTime() > 23850);
        st.addProperty("health", Math.round(health * 10.0) / 10.0);
        st.addProperty("food", food);
        st.addProperty("activeStatus", activeStatus);
        st.addProperty("lastResult", lastResult);
        st.addProperty("queueSize", getQueueSize());
        st.addProperty("heldItem", heldItemName);

        JsonObject posObj = new JsonObject();
        posObj.addProperty("x", Math.round(x * 10.0) / 10.0);
        posObj.addProperty("y", Math.round(y * 10.0) / 10.0);
        posObj.addProperty("z", Math.round(z * 10.0) / 10.0);
        posObj.addProperty("yaw", Math.round(yaw));
        posObj.addProperty("pitch", Math.round(pitch));
        st.add("position", posObj);

        JsonObject invObj = new JsonObject();
        for (var e : inventory.entrySet()) {
            if (e.getValue() > 0) invObj.addProperty(e.getKey(), e.getValue());
        }
        st.add("inventory", invObj);
        st.add("nearbyPlayers", playersArr);
        st.add("nearbyHostiles", mobsArr);
        st.add("nearbyItems", itemsArr);

        JsonObject poiObj = new JsonObject();
        for (var e : poiMap.entrySet()) {
            JsonArray arr = new JsonArray();
            for (int[] c : e.getValue()) {
                JsonArray pt = new JsonArray();
                pt.add(c[0]); pt.add(c[1]); pt.add(c[2]);
                arr.add(pt);
            }
            poiObj.add(e.getKey(), arr);
        }
        st.add("nearbyBlocks", poiObj);

        JsonObject metrics = new JsonObject();
        metrics.addProperty("totalMined", totalMined);
        metrics.addProperty("totalPlaced", totalPlaced);
        metrics.addProperty("totalCrafted", totalCrafted);
        metrics.addProperty("totalWalked", Math.round(totalWalked * 10.0) / 10.0);
        st.add("metrics", metrics);

        JsonArray chatArr = new JsonArray();
        synchronized (recentChat) {
            for (JsonObject c : recentChat) chatArr.add(c);
        }
        st.add("recentChat", chatArr);

        JsonArray logArr = new JsonArray();
        synchronized (recentLogs) {
            for (JsonObject l : recentLogs) logArr.add(l);
        }
        st.add("recentLogs", logArr);

        latestStateJson = gson.toJson(st);
    }

    // ==================== PERSISTENCE & UTILS ====================
    private void broadcastChat(String msg) {
        Bukkit.broadcast(Component.text("§b<dafeiyu> §f" + msg));
        recordIncomingChat("dafeiyu", msg);
    }

    private int invCount(String key) {
        return inventory.getOrDefault(key, 0);
    }

    private void addInv(String key, int amt) {
        if (amt <= 0) return;
        inventory.put(key, invCount(key) + amt);
    }

    private void consumeInv(String key, int amt) {
        int cur = invCount(key);
        if (cur <= amt) inventory.remove(key);
        else inventory.put(key, cur - amt);
    }

    private Material resolveMaterial(String name) {
        if (name == null || name.isBlank()) return null;
        return Material.matchMaterial(name.toUpperCase(Locale.ROOT));
    }

    private String str(JsonObject o, String k, String def) {
        return o.has(k) && !o.get(k).isJsonNull() ? o.get(k).getAsString() : def;
    }

    private double dbl(JsonObject o, String k, double def) {
        return o.has(k) && !o.get(k).isJsonNull() ? o.get(k).getAsDouble() : def;
    }

    private String fmtPos() {
        return String.format("(%.1f, %.1f, %.1f)", x, y, z);
    }

    private void loadState() {
        if (!stateFile.exists()) return;
        try {
            String raw = Files.readString(stateFile.toPath(), StandardCharsets.UTF_8);
            JsonObject o = gson.fromJson(raw, JsonObject.class);
            if (o == null) return;
            worldName = str(o, "world", worldName);
            x = dbl(o, "x", x);
            y = dbl(o, "y", y);
            z = dbl(o, "z", z);
            yaw = (float) dbl(o, "yaw", yaw);
            health = dbl(o, "health", 20.0);
            food = (int) dbl(o, "food", 20);
            totalMined = (int) dbl(o, "totalMined", 0);
            totalPlaced = (int) dbl(o, "totalPlaced", 0);
            totalCrafted = (int) dbl(o, "totalCrafted", 0);
            totalWalked = dbl(o, "totalWalked", 0);
            if (o.has("inventory") && o.get("inventory").isJsonObject()) {
                inventory.clear();
                for (var e : o.getAsJsonObject("inventory").entrySet()) {
                    int v = e.getValue().getAsInt();
                    if (v > 0) inventory.put(e.getKey(), v);
                }
            }
        } catch (Exception e) {
            plugin.getLogger().warning("Failed to load dafeiyu_state.json: " + e.getMessage());
        }
    }

    private void saveState() {
        try {
            if (stateFile.getParentFile() != null) stateFile.getParentFile().mkdirs();
            JsonObject o = new JsonObject();
            o.addProperty("world", worldName);
            o.addProperty("x", x);
            o.addProperty("y", y);
            o.addProperty("z", z);
            o.addProperty("yaw", yaw);
            o.addProperty("health", health);
            o.addProperty("food", food);
            o.addProperty("totalMined", totalMined);
            o.addProperty("totalPlaced", totalPlaced);
            o.addProperty("totalCrafted", totalCrafted);
            o.addProperty("totalWalked", totalWalked);
            JsonObject inv = new JsonObject();
            for (var e : inventory.entrySet()) {
                if (e.getValue() > 0) inv.addProperty(e.getKey(), e.getValue());
            }
            o.add("inventory", inv);
            Files.writeString(stateFile.toPath(), gson.toJson(o), StandardCharsets.UTF_8);
        } catch (IOException e) {
            plugin.getLogger().warning("Failed to save dafeiyu_state.json: " + e.getMessage());
        }
    }
}
