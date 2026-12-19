package icu.jiangjiangze.dafeiyunative;

import com.google.gson.Gson;
import com.google.gson.JsonObject;
import com.sun.net.httpserver.HttpExchange;
import com.sun.net.httpserver.HttpServer;
import io.papermc.paper.event.player.AsyncChatEvent;
import net.kyori.adventure.text.serializer.plain.PlainTextComponentSerializer;
import org.bukkit.Bukkit;
import org.bukkit.command.Command;
import org.bukkit.command.CommandSender;
import org.bukkit.entity.Player;
import org.bukkit.event.EventHandler;
import org.bukkit.event.Listener;
import org.bukkit.plugin.java.JavaPlugin;
import org.bukkit.scheduler.BukkitTask;

import java.io.File;
import java.io.IOException;
import java.io.OutputStream;
import java.net.InetSocketAddress;
import java.nio.charset.StandardCharsets;
import java.util.List;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.concurrent.Executors;

public final class DaFeiYuNativePlugin extends JavaPlugin implements Listener {

    private int httpPort;
    private java.util.concurrent.ExecutorService httpWorkers;
    private final Gson gson = new Gson();
    private final List<OutputStream> sseClients = new CopyOnWriteArrayList<>();

    private NativeAgent agent;
    private BukkitTask tickTask;
    private HttpServer httpServer;

    @Override
    public void onEnable() {
        saveDefaultConfig();
        httpPort = getConfig().getInt("http-port", 38767);
        if (httpPort < 1 || httpPort > 65535) throw new IllegalArgumentException("Invalid body HTTP port");
        File stateFile = new File(getConfig().getString("state-file", "dafeiyu_state.json"));
        if (!stateFile.isAbsolute()) stateFile = new File(getDataFolder(), stateFile.getPath());
        agent = new NativeAgent(this, stateFile, this::broadcastSse);

        Bukkit.getPluginManager().registerEvents(this, this);

        // Initialize agent 1 tick after world load
        Bukkit.getScheduler().runTaskLater(this, () -> {
            agent.init();
            tickTask = Bukkit.getScheduler().runTaskTimer(this, agent::tick, 1L, 1L);
            getLogger().info("DaFeiYuNative agent initialized: " + agent.getStatusSummary());
        }, 20L);

        startHttpServer();
    }

    @Override
    public void onDisable() {
        if (tickTask != null) tickTask.cancel();
        if (agent != null) agent.shutdown();
        for (OutputStream os : sseClients) {
            try { os.close(); } catch (Exception ignored) {}
        }
        sseClients.clear();
        if (httpServer != null) {
            httpServer.stop(0);
            httpServer = null;
        }
        if (httpWorkers != null) httpWorkers.shutdownNow();
        getLogger().info("DaFeiYuNative disabled cleanly.");
    }

    @EventHandler
    public void onAsyncChat(AsyncChatEvent event) {
        String sender = event.getPlayer().getName();
        String msg = PlainTextComponentSerializer.plainText().serialize(event.message());
        if (agent != null) {
            agent.recordIncomingChat(sender, msg);
        }
    }

    @Override
    public boolean onCommand(CommandSender sender, Command command, String label, String[] args) {
        if (!command.getName().equalsIgnoreCase("dafeiyu")) return false;
        if (agent == null) {
            sender.sendMessage("§c[dafeiyu] Agent not initialized yet.");
            return true;
        }
        if (args.length > 0 && args[0].equalsIgnoreCase("here") && sender instanceof Player p) {
            if (!p.hasPermission("dafeiyu.manage.here")) {
                sender.sendMessage("No permission to move dafeiyu.");
                return true;
            }
            agent.teleportTo(p.getLocation());
            sender.sendMessage("§b[dafeiyu] Teleported native agent to your location.");
            return true;
        }
        sender.sendMessage("§b[dafeiyu] §f" + agent.getStatusSummary());
        return true;
    }

    private void broadcastSse(String json) {
        byte[] payload = ("data: " + json + "\n\n").getBytes(StandardCharsets.UTF_8);
        for (OutputStream os : sseClients) {
            try {
                os.write(payload);
                os.flush();
            } catch (IOException e) {
                sseClients.remove(os);
                try { os.close(); } catch (Exception ignored) {}
            }
        }
    }

    private void startHttpServer() {
        try {
            httpServer = HttpServer.create(new InetSocketAddress("127.0.0.1", httpPort), 0);
            httpWorkers = Executors.newFixedThreadPool(4);
            httpServer.setExecutor(httpWorkers);

            httpServer.createContext("/health", ex -> {
                JsonObject o = new JsonObject();
                o.addProperty("ok", true);
                o.addProperty("agent", "dafeiyu");
                o.addProperty("version", "1.0.0");
                o.addProperty("queueSize", agent != null ? agent.getQueueSize() : 0);
                sendJson(ex, 200, gson.toJson(o));
            });

            httpServer.createContext("/state", ex -> {
                String json = (agent != null) ? agent.getLatestStateJson() : "{\"ok\":false}";
                sendJson(ex, 200, json);
            });

            httpServer.createContext("/fpv.png", ex -> {
                VoxelRenderer.WorldSnapshot snap = (agent != null) ? agent.getLatestSnapshot() : null;
                if (snap == null) {
                    sendText(ex, 503, "snapshot not ready");
                    return;
                }
                byte[] png = VoxelRenderer.renderFirstPersonPng(snap);
                sendBytes(ex, 200, "image/png", png);
            });

            httpServer.createContext("/map.png", ex -> {
                VoxelRenderer.WorldSnapshot snap = (agent != null) ? agent.getLatestSnapshot() : null;
                if (snap == null) {
                    sendText(ex, 503, "snapshot not ready");
                    return;
                }
                byte[] png = VoxelRenderer.renderOverheadMapPng(snap);
                sendBytes(ex, 200, "image/png", png);
            });

            httpServer.createContext("/exec", ex -> {
                if (!"POST".equalsIgnoreCase(ex.getRequestMethod())) {
                    sendJson(ex, 405, "{\"ok\":false,\"error\":\"POST required\"}");
                    return;
                }
                String media = ex.getRequestHeaders().getFirst("Content-Type");
                if (ex.getRequestHeaders().getFirst("Origin") != null || media == null
                    || !"application/json".equalsIgnoreCase(media.split(";", 2)[0].trim())) {
                    sendJson(ex, 415, "{\"ok\":false,\"error\":\"local JSON client required\"}");
                    return;
                }
                byte[] bytes;
                try (var in = ex.getRequestBody()) { bytes = in.readNBytes(NativePolicy.MAX_BODY + 1); }
                if (bytes.length > NativePolicy.MAX_BODY) {
                    sendJson(ex, 413, "{\"ok\":false,\"error\":\"batch too large\"}");
                    return;
                }
                String body = new String(bytes, StandardCharsets.UTF_8);
                try {
                    JsonObject req = gson.fromJson(body, JsonObject.class);
                    if (req == null) {
                        sendJson(ex, 400, "{\"ok\":false,\"error\":\"empty json\"}");
                        return;
                    }
                    // Queue replacement and activeIntent belong to Paper's main thread.
                    var task = Bukkit.getScheduler().callSyncMethod(this, () -> agent.enqueueIntents(req));
                    try {
                        JsonObject res = task.get(2, java.util.concurrent.TimeUnit.SECONDS);
                        sendJson(ex, res.get("ok").getAsBoolean() ? 202 : 400, gson.toJson(res));
                    } catch (java.util.concurrent.TimeoutException timeout) {
                        task.cancel(false);
                        sendJson(ex, 503, "{\"ok\":false,\"status\":\"acceptance_unknown\"}");
                    }
                } catch (Exception e) {
                    JsonObject err = new JsonObject();
                    err.addProperty("ok", false);
                    err.addProperty("error", e.getMessage());
                    sendJson(ex, 400, gson.toJson(err));
                }
            });

            httpServer.createContext("/events", ex -> {
                ex.getResponseHeaders().set("Content-Type", "text/event-stream; charset=utf-8");
                ex.getResponseHeaders().set("Cache-Control", "no-cache");
                ex.getResponseHeaders().set("Connection", "keep-alive");
                ex.sendResponseHeaders(200, 0);
                OutputStream os = ex.getResponseBody();
                sseClients.add(os);
                try {
                    os.write("data: {\"type\":\"connected\",\"agent\":\"dafeiyu\"}\n\n".getBytes(StandardCharsets.UTF_8));
                    os.flush();
                } catch (IOException e) {
                    sseClients.remove(os);
                }
            });

            httpServer.start();
            getLogger().info("DaFeiYuNative HTTP API listening on 127.0.0.1:" + httpPort);
        } catch (IOException e) {
            getLogger().severe("Failed to start DaFeiYuNative HTTP server: " + e.getMessage());
        }
    }

    private void sendJson(HttpExchange ex, int code, String json) throws IOException {
        sendBytes(ex, code, "application/json; charset=utf-8", json.getBytes(StandardCharsets.UTF_8));
    }

    private void sendText(HttpExchange ex, int code, String text) throws IOException {
        sendBytes(ex, code, "text/plain; charset=utf-8", text.getBytes(StandardCharsets.UTF_8));
    }

    private void sendBytes(HttpExchange ex, int code, String contentType, byte[] data) throws IOException {
        ex.getResponseHeaders().set("Content-Type", contentType);
        ex.getResponseHeaders().set("Cache-Control", "no-store");
        ex.sendResponseHeaders(code, data.length);
        try (OutputStream os = ex.getResponseBody()) {
            os.write(data);
        }
    }
}
