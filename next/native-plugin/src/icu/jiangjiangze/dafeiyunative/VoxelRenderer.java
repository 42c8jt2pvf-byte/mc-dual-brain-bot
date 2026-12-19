package icu.jiangjiangze.dafeiyunative;

import org.bukkit.Material;

import javax.imageio.ImageIO;
import java.awt.Color;
import java.awt.Font;
import java.awt.Graphics2D;
import java.awt.RenderingHints;
import java.awt.image.BufferedImage;
import java.awt.image.DataBufferInt;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.util.List;

/**
 * Pure-Java 21 CPU Voxel Raycaster (First-Person 3D Camera) + Overhead Semantic Radar.
 * Runs 100% off the Minecraft main thread using an immutable WorldSnapshot.
 */
public final class VoxelRenderer {

    public static final int GRID_RX = 20; // 41x25x41 voxel grid
    public static final int GRID_RY = 12;
    public static final int GRID_RZ = 20;
    public static final int GX = GRID_RX * 2 + 1;
    public static final int GY = GRID_RY * 2 + 1;
    public static final int GZ = GRID_RZ * 2 + 1;

    // Compact material category IDs for ultra-fast snapshotting & rendering
    public static final byte MAT_AIR = 0;
    public static final byte MAT_GRASS = 1;
    public static final byte MAT_DIRT = 2;
    public static final byte MAT_STONE = 3;
    public static final byte MAT_WOOD_LOG = 4;
    public static final byte MAT_LEAVES = 5;
    public static final byte MAT_PLANKS = 6;
    public static final byte MAT_WATER = 7;
    public static final byte MAT_SAND = 8;
    public static final byte MAT_ORE_IRON = 9;
    public static final byte MAT_ORE_COAL = 10;
    public static final byte MAT_ORE_GOLD = 11;
    public static final byte MAT_ORE_DIAMOND = 12;
    public static final byte MAT_CROP = 13;
    public static final byte MAT_CHEST = 14;
    public static final byte MAT_FURNACE = 15;
    public static final byte MAT_CRAFTING = 16;
    public static final byte MAT_TORCH = 17;
    public static final byte MAT_GLASS = 18;
    public static final byte MAT_BED = 19;
    public static final byte MAT_FLOWER = 20;
    public static final byte MAT_FARMLAND = 21;
    public static final byte MAT_SNOW = 22;
    public static final byte MAT_LAVA = 23;
    public static final byte MAT_SOLID_OTHER = 24;

    public static final class EntityBlip {
        public final String name;
        public final String kind; // "player", "hostile", "passive", "item"
        public final double x, y, z;
        public final double dist;

        public EntityBlip(String name, String kind, double x, double y, double z, double dist) {
            this.name = name;
            this.kind = kind;
            this.x = x;
            this.y = y;
            this.z = z;
            this.dist = dist;
        }
    }

    public static final class WorldSnapshot {
        public final int originX, originY, originZ;
        public final double eyeX, eyeY, eyeZ;
        public final float yaw, pitch;
        public final long worldTime;
        public final double health;
        public final int food;
        public final String activeAction;
        private final byte[] voxels; // index = (dx * GY + dy) * GZ + dz
        public final List<EntityBlip> entities;

        // Snapshot-local: polling clients cannot grow an unbounded cache. Two endpoints
        // may render concurrently, and each format is encoded at most once per snapshot.
        private final Object fpvLock = new Object(), mapLock = new Object();
        private byte[] fpvPng, mapPng;

        public WorldSnapshot(int originX, int originY, int originZ,
                             double eyeX, double eyeY, double eyeZ,
                             float yaw, float pitch, long worldTime,
                             double health, int food, String activeAction,
                             byte[] voxels, List<EntityBlip> entities) {
            this.originX = originX;
            this.originY = originY;
            this.originZ = originZ;
            this.eyeX = eyeX;
            this.eyeY = eyeY;
            this.eyeZ = eyeZ;
            this.yaw = yaw;
            this.pitch = pitch;
            this.worldTime = worldTime;
            this.health = health;
            this.food = food;
            this.activeAction = activeAction;
            if (voxels.length != GX * GY * GZ) throw new IllegalArgumentException("voxel grid size");
            this.voxels = voxels.clone();
            this.entities = List.copyOf(entities);
        }

        public byte getVoxel(int wx, int wy, int wz) {
            int dx = wx - originX + GRID_RX;
            int dy = wy - originY + GRID_RY;
            int dz = wz - originZ + GRID_RZ;
            if (dx < 0 || dx >= GX || dy < 0 || dy >= GY || dz < 0 || dz >= GZ) return MAT_AIR;
            return voxels[(dx * GY + dy) * GZ + dz];
        }
    }

    public static byte classify(Material m) {
        if (m == null || m.isAir()) return MAT_AIR;
        String n = m.name();
        if (m == Material.WATER) return MAT_WATER;
        if (m == Material.LAVA) return MAT_LAVA;
        if (m == Material.GRASS_BLOCK) return MAT_GRASS;
        if (m == Material.FARMLAND) return MAT_FARMLAND;
        if (m == Material.DIRT || m == Material.COARSE_DIRT || m == Material.ROOTED_DIRT || m == Material.PODZOL || m == Material.MUD) return MAT_DIRT;
        if (n.contains("LOG") || n.contains("WOOD") || n.contains("STEM")) return MAT_WOOD_LOG;
        if (n.contains("LEAVES")) return MAT_LEAVES;
        if (n.contains("PLANKS") || n.contains("FENCE") || n.contains("DOOR") || n.contains("SIGN") || n.contains("STAIRS") && n.contains("OAK")) return MAT_PLANKS;
        if (n.contains("SAND") || n.contains("GRAVEL")) return MAT_SAND;
        if (n.contains("IRON_ORE") || n.contains("COPPER_ORE")) return MAT_ORE_IRON;
        if (n.contains("COAL_ORE")) return MAT_ORE_COAL;
        if (n.contains("GOLD_ORE")) return MAT_ORE_GOLD;
        if (n.contains("DIAMOND_ORE") || n.contains("EMERALD_ORE") || n.contains("LAPIS_ORE")) return MAT_ORE_DIAMOND;
        if (m == Material.WHEAT || m == Material.CARROTS || m == Material.POTATOES || m == Material.BEETROOTS || m == Material.SUGAR_CANE || n.contains("SAPLING")) return MAT_CROP;
        if (m == Material.CHEST || m == Material.TRAPPED_CHEST || m == Material.BARREL || m == Material.ENDER_CHEST) return MAT_CHEST;
        if (m == Material.FURNACE || m == Material.BLAST_FURNACE || m == Material.SMOKER) return MAT_FURNACE;
        if (m == Material.CRAFTING_TABLE) return MAT_CRAFTING;
        if (n.contains("TORCH") || m == Material.LANTERN || m == Material.GLOWSTONE) return MAT_TORCH;
        if (n.contains("GLASS")) return MAT_GLASS;
        if (n.contains("BED")) return MAT_BED;
        if (n.contains("SNOW") || n.contains("ICE")) return MAT_SNOW;
        if (n.contains("FLOWER") || m == Material.DANDELION || m == Material.POPPY || m == Material.SHORT_GRASS || m == Material.TALL_GRASS || m == Material.FERN) return MAT_FLOWER;
        if (m.isSolid()) return MAT_STONE;
        return MAT_AIR;
    }

    private static int baseColor(byte mat, int face) {
        // face: 0=top(+Y), 1=bottom(-Y), 2=N/S(Z), 3=E/W(X)
        return switch (mat) {
            case MAT_GRASS -> (face == 0) ? 0x5EA83A : 0x7A5638;
            case MAT_DIRT -> 0x865E3C;
            case MAT_FARMLAND -> (face == 0) ? 0x523620 : 0x7A5638;
            case MAT_STONE -> 0x858A90;
            case MAT_WOOD_LOG -> (face == 0 || face == 1) ? 0xB08D57 : 0x6B4E2E;
            case MAT_LEAVES -> 0x3F7E2E;
            case MAT_PLANKS -> 0xB98E55;
            case MAT_WATER -> 0x3578D6;
            case MAT_SAND -> 0xDECFA0;
            case MAT_ORE_IRON -> 0xC49C82;
            case MAT_ORE_COAL -> 0x363A3F;
            case MAT_ORE_GOLD -> 0xE8C745;
            case MAT_ORE_DIAMOND -> 0x4CE2E2;
            case MAT_CROP -> 0x84C834;
            case MAT_CHEST -> 0xB87A2B;
            case MAT_FURNACE -> 0x666B70;
            case MAT_CRAFTING -> (face == 0) ? 0xA86E3E : 0x9C6B3B;
            case MAT_TORCH -> 0xFFD95A;
            case MAT_GLASS -> 0xBCE8F7;
            case MAT_BED -> 0xD94545;
            case MAT_FLOWER -> 0xE67AC2;
            case MAT_SNOW -> 0xEDF4FA;
            case MAT_LAVA -> 0xF25C19;
            default -> 0x989BA0;
        };
    }

    private static int skyColor(long worldTime, double dirY) {
        long t = ((worldTime % 24000L) + 24000L) % 24000L;
        int top, horizon;
        if (t < 11500) { // day
            top = 0x5D9CFF;
            horizon = 0xB8DBFF;
        } else if (t < 13500 || t > 22500) { // dusk/dawn
            top = 0x4A5E9E;
            horizon = 0xE8956B;
        } else { // night
            top = 0x0B132B;
            horizon = 0x1C2541;
        }
        double k = Math.max(0.0, Math.min(1.0, dirY * 1.4));
        return lerpColor(horizon, top, k);
    }

    private static int lerpColor(int c1, int c2, double t) {
        t = Math.max(0.0, Math.min(1.0, t));
        int r1 = (c1 >> 16) & 0xFF, g1 = (c1 >> 8) & 0xFF, b1 = c1 & 0xFF;
        int r2 = (c2 >> 16) & 0xFF, g2 = (c2 >> 8) & 0xFF, b2 = c2 & 0xFF;
        int r = (int) (r1 + (r2 - r1) * t);
        int g = (int) (g1 + (g2 - g1) * t);
        int b = (int) (b1 + (b2 - b1) * t);
        return (r << 16) | (g << 8) | b;
    }

    private static int shadeColor(int rgb, double mul) {
        int r = Math.min(255, Math.max(0, (int) (((rgb >> 16) & 0xFF) * mul)));
        int g = Math.min(255, Math.max(0, (int) (((rgb >> 8) & 0xFF) * mul)));
        int b = Math.min(255, Math.max(0, (int) ((rgb & 0xFF) * mul)));
        return (r << 16) | (g << 8) | b;
    }

    public static byte[] renderFirstPersonPng(WorldSnapshot snap) throws IOException {
        synchronized (snap.fpvLock) {
            if (snap.fpvPng == null) snap.fpvPng = encodeFirstPersonPng(snap);
            return snap.fpvPng.clone();
        }
    }

    private static byte[] encodeFirstPersonPng(WorldSnapshot snap) throws IOException {
        final int W = 240, H = 144;
        BufferedImage img = new BufferedImage(W, H, BufferedImage.TYPE_INT_RGB);
        int[] rgb = ((DataBufferInt) img.getRaster().getDataBuffer()).getData();
        double[] zbuf = new double[W * H];

        // Minecraft yaw: 0=+Z, 90=-X, 180=-Z, 270=+X
        double yawRad = Math.toRadians(snap.yaw);
        double pitchRad = Math.toRadians(snap.pitch);
        double fx = -Math.sin(yawRad) * Math.cos(pitchRad);
        double fy = -Math.sin(pitchRad);
        double fz = Math.cos(yawRad) * Math.cos(pitchRad);

        // Right vector = normalize(forward x up(0,1,0))
        double rx = -fz;
        double ry = 0.0;
        double rz = fx;
        double rlen = Math.hypot(rx, rz);
        if (rlen < 1e-6) { rx = 1; rz = 0; } else { rx /= rlen; rz /= rlen; }

        // Camera up = right x forward
        double ux = ry * fz - rz * fy;
        double uy = rz * fx - rx * fz;
        double uz = rx * fy - ry * fx;

        double fovScaleX = Math.tan(Math.toRadians(38.0)); // 76 deg horizontal FOV
        double fovScaleY = fovScaleX * ((double) H / W);
        double maxDist = 20.0;

        for (int py = 0; py < H; py++) {
            double ny = (1.0 - 2.0 * (py + 0.5) / H) * fovScaleY;
            for (int px = 0; px < W; px++) {
                double nx = (2.0 * (px + 0.5) / W - 1.0) * fovScaleX;
                double dx = fx + rx * nx + ux * ny;
                double dy = fy + ry * nx + uy * ny;
                double dz = fz + rz * nx + uz * ny;
                double invLen = 1.0 / Math.sqrt(dx * dx + dy * dy + dz * dz);
                dx *= invLen;
                dy *= invLen;
                dz *= invLen;

                // 3D DDA voxel traversal
                int bx = (int) Math.floor(snap.eyeX);
                int by = (int) Math.floor(snap.eyeY);
                int bz = (int) Math.floor(snap.eyeZ);

                int stepX = dx >= 0 ? 1 : -1;
                int stepY = dy >= 0 ? 1 : -1;
                int stepZ = dz >= 0 ? 1 : -1;

                double tDeltaX = (Math.abs(dx) < 1e-8) ? 1e9 : Math.abs(1.0 / dx);
                double tDeltaY = (Math.abs(dy) < 1e-8) ? 1e9 : Math.abs(1.0 / dy);
                double tDeltaZ = (Math.abs(dz) < 1e-8) ? 1e9 : Math.abs(1.0 / dz);

                double tMaxX = (Math.abs(dx) < 1e-8) ? 1e9 : ((stepX > 0 ? (bx + 1.0 - snap.eyeX) : (snap.eyeX - bx)) * tDeltaX);
                double tMaxY = (Math.abs(dy) < 1e-8) ? 1e9 : ((stepY > 0 ? (by + 1.0 - snap.eyeY) : (snap.eyeY - by)) * tDeltaY);
                double tMaxZ = (Math.abs(dz) < 1e-8) ? 1e9 : ((stepZ > 0 ? (bz + 1.0 - snap.eyeZ) : (snap.eyeZ - bz)) * tDeltaZ);

                double t = 0.0;
                int face = 0;
                byte hit = MAT_AIR;
                boolean hitWater = false;

                for (int i = 0; i < 42; i++) {
                    if (tMaxX < tMaxY && tMaxX < tMaxZ) {
                        bx += stepX;
                        t = tMaxX;
                        tMaxX += tDeltaX;
                        face = 3;
                    } else if (tMaxY < tMaxZ) {
                        by += stepY;
                        t = tMaxY;
                        tMaxY += tDeltaY;
                        face = (stepY > 0) ? 1 : 0;
                    } else {
                        bz += stepZ;
                        t = tMaxZ;
                        tMaxZ += tDeltaZ;
                        face = 2;
                    }
                    if (t > maxDist) break;
                    byte v = snap.getVoxel(bx, by, bz);
                    if (v != MAT_AIR) {
                        if (v == MAT_WATER) {
                            hitWater = true;
                            hit = v;
                            break;
                        }
                        hit = v;
                        break;
                    }
                }

                int sky = skyColor(snap.worldTime, dy);
                int pixelColor;
                if (hit != MAT_AIR) {
                    int bc = baseColor(hit, face);
                    double faceShade = switch (face) {
                        case 0 -> 1.00;
                        case 2 -> 0.85;
                        case 3 -> 0.74;
                        default -> 0.58;
                    };
                    // subtle block-edge checker for crisp 3D depth perception
                    if (((bx + by + bz) & 1) == 0) faceShade *= 0.96;
                    int shaded = shadeColor(bc, faceShade);
                    if (hitWater) shaded = lerpColor(shaded, sky, 0.22);
                    double fog = Math.max(0.0, Math.min(0.75, (t - 8.0) / 14.0));
                    pixelColor = lerpColor(shaded, sky, fog);
                    zbuf[py * W + px] = t;
                } else {
                    pixelColor = sky;
                    zbuf[py * W + px] = maxDist + 1.0;
                }
                rgb[py * W + px] = pixelColor;
            }
        }

        // Project nearby entities as depth-buffered billboards
        Graphics2D g = img.createGraphics();
        g.setRenderingHint(RenderingHints.KEY_TEXT_ANTIALIASING, RenderingHints.VALUE_TEXT_ANTIALIAS_ON);
        g.setFont(new Font("SansSerif", Font.BOLD, 9));

        for (EntityBlip e : snap.entities) {
            double vx = e.x - snap.eyeX;
            double vy = (e.y + 0.9) - snap.eyeY;
            double vz = e.z - snap.eyeZ;
            double cz = vx * fx + vy * fy + vz * fz;
            if (cz < 0.4 || cz > maxDist) continue;
            double cx = vx * rx + vy * ry + vz * rz;
            double cy = vx * ux + vy * uy + vz * uz;

            int sx = (int) ((0.5 + (cx / (cz * fovScaleX)) * 0.5) * W);
            int sy = (int) ((0.5 - (cy / (cz * fovScaleY)) * 0.5) * H);
            int bw = Math.max(4, (int) (0.7 / (cz * fovScaleX) * W * 0.5));
            int bh = Math.max(6, (int) (1.7 / (cz * fovScaleY) * H * 0.5));
            if (sx + bw < 0 || sx - bw >= W || sy + bh < 0 || sy - bh >= H) continue;

            // Check center depth
            int checkX = Math.max(0, Math.min(W - 1, sx));
            int checkY = Math.max(0, Math.min(H - 1, sy));
            if (cz > zbuf[checkY * W + checkX] + 0.6) continue;

            Color c = switch (e.kind) {
                case "player" -> new Color(0x49, 0xD2, 0xFF);
                case "hostile" -> new Color(0xFF, 0x45, 0x45);
                case "item" -> new Color(0xFF, 0xD4, 0x47);
                default -> new Color(0x88, 0xE6, 0x67);
            };
            g.setColor(c);
            g.fillRect(sx - bw / 2, sy - bh / 2, bw, bh);
            g.setColor(Color.BLACK);
            g.drawRect(sx - bw / 2, sy - bh / 2, bw, bh);
            if (e.dist < 14.0) {
                String lbl = e.name.length() > 12 ? e.name.substring(0, 12) : e.name;
                g.setColor(new Color(0, 0, 0, 160));
                g.fillRect(sx - 20, Math.max(2, sy - bh / 2 - 11), 48, 10);
                g.setColor(Color.WHITE);
                g.drawString(lbl, sx - 18, Math.max(10, sy - bh / 2 - 3));
            }
        }

        // Crosshair
        g.setColor(new Color(255, 255, 255, 190));
        g.drawLine(W / 2 - 4, H / 2, W / 2 + 4, H / 2);
        g.drawLine(W / 2, H / 2 - 4, W / 2, H / 2 + 4);

        // Minimal HUD bar
        g.setColor(new Color(14, 22, 42, 175));
        g.fillRect(0, H - 15, W, 15);
        g.setColor(new Color(0x7D, 0xB8, 0xFF));
        String hud = String.format("dafeiyu FPV | HP %.0f | Food %d | (%d,%d,%d)",
                snap.health, snap.food, snap.originX, snap.originY, snap.originZ);
        g.drawString(hud, 5, H - 4);
        g.dispose();

        ByteArrayOutputStream baos = new ByteArrayOutputStream(16384);
        ImageIO.write(img, "png", baos);
        return baos.toByteArray();
    }

    public static byte[] renderOverheadMapPng(WorldSnapshot snap) throws IOException {
        synchronized (snap.mapLock) {
            if (snap.mapPng == null) snap.mapPng = encodeOverheadMapPng(snap);
            return snap.mapPng.clone();
        }
    }

    private static byte[] encodeOverheadMapPng(WorldSnapshot snap) throws IOException {
        final int CELL = 5;
        final int SIZE = GX * CELL; // 205x205
        final int PAD = 16;
        final int W = SIZE + PAD * 2;
        final int H = SIZE + PAD * 2 + 16;

        BufferedImage img = new BufferedImage(W, H, BufferedImage.TYPE_INT_RGB);
        Graphics2D g = img.createGraphics();
        g.setColor(new Color(0x11, 0x19, 0x2C));
        g.fillRect(0, 0, W, H);

        for (int dx = 0; dx < GX; dx++) {
            for (int dz = 0; dz < GZ; dz++) {
                byte topMat = MAT_AIR;
                int topY = 0;
                for (int dy = GY - 1; dy >= 0; dy--) {
                    byte v = snap.voxels[(dx * GY + dy) * GZ + dz];
                    if (v != MAT_AIR) {
                        topMat = v;
                        topY = dy;
                        break;
                    }
                }
                int col = (topMat == MAT_AIR) ? 0x192338 : baseColor(topMat, 0);
                double hShade = 0.72 + 0.022 * topY;
                int shaded = shadeColor(col, Math.min(1.2, Math.max(0.55, hShade)));
                g.setColor(new Color(shaded));
                g.fillRect(PAD + dx * CELL, PAD + dz * CELL, CELL, CELL);
            }
        }

        // Draw entities
        for (EntityBlip e : snap.entities) {
            int px = PAD + (int) Math.round((e.x - snap.originX + GRID_RX) * CELL);
            int pz = PAD + (int) Math.round((e.z - snap.originZ + GRID_RZ) * CELL);
            if (px < PAD || px > PAD + SIZE || pz < PAD || pz > PAD + SIZE) continue;
            Color c = switch (e.kind) {
                case "player" -> new Color(0x38, 0xE8, 0xFF);
                case "hostile" -> new Color(0xFF, 0x3B, 0x3B);
                case "item" -> new Color(0xFF, 0xD4, 0x47);
                default -> new Color(0x88, 0xE6, 0x67);
            };
            g.setColor(c);
            g.fillOval(px - 3, pz - 3, 6, 6);
            g.setColor(Color.BLACK);
            g.drawOval(px - 3, pz - 3, 6, 6);
        }

        // Draw dafeiyu center & facing arrow
        int cx = PAD + GRID_RX * CELL + CELL / 2;
        int cz = PAD + GRID_RZ * CELL + CELL / 2;
        double yawRad = Math.toRadians(snap.yaw);
        int ax = cx + (int) Math.round(-Math.sin(yawRad) * 11);
        int az = cz + (int) Math.round(Math.cos(yawRad) * 11);
        g.setColor(Color.WHITE);
        g.drawLine(cx, cz, ax, az);
        g.setColor(new Color(0x58, 0x68, 0xA8));
        g.fillOval(cx - 4, cz - 4, 8, 8);
        g.setColor(Color.WHITE);
        g.drawOval(cx - 4, cz - 4, 8, 8);

        // Compass & legend
        g.setFont(new Font("SansSerif", Font.BOLD, 10));
        g.setColor(new Color(0x9C, 0xBA, 0xFF));
        g.drawString("N", W / 2 - 3, 12);
        g.drawString(String.format("Radar 41x41 | (%d,%d,%d)", snap.originX, snap.originY, snap.originZ), 8, H - 5);
        g.dispose();

        ByteArrayOutputStream baos = new ByteArrayOutputStream(16384);
        ImageIO.write(img, "png", baos);
        return baos.toByteArray();
    }
}
