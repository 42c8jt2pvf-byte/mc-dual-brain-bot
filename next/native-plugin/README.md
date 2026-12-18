# DaFeiYuNative (Paper 1.21.6 Server-Native AI Plugin)

Server-native Minecraft 1.21.6 companion (`dafeiyu`, lowercase) running directly inside Paper's 20 TPS JVM without Mineflayer protocol emulation.

## Capabilities
- **20 TPS Pure-Survival Entity**: Persistent visible avatar (`dafeiyu [Native]`) with custom skin skull, armor, held-tool visualization, smooth walking/mining/idle animations, hostile mob evade reflex, and persisted survival inventory (`/opt/mc/native-agent/dafeiyu_state.json`).
- **Off-Thread Dual-Eye Vision**:
  - `GET /fpv.png` — 240×144 First-Person 3D DDA voxel raycaster with directional face shading, day/night sky, distance fog, and depth-buffered entity billboards.
  - `GET /map.png` — 41×41 overhead semantic radar with height shading, entities, and facing arrow.
- **Native Intent DSL Executor (`POST /exec`)**: Executes multi-step structured survival intents directly at 20 TPS (`walk_to`, `follow_player`, `look_at`, `mine_block`, `place_block`, `craft`, `farm_harvest_replant`, `plant_sapling`, `chest_store`, `chest_take`, `eat`, `chat`, `emote`, `wait`) with zero JS script transpilation.
- **Live Telemetry & Events**: `GET /health`, `GET /state`, `GET /events` (SSE), plus in-game `/dafeiyu status|here`.

## Build (JDK 21 on Paper host)
```bash
CP=$(find /opt/mc/paper/libraries -name "*.jar" | tr "\n" ":")
mkdir -p build/classes
javac --release 21 -encoding UTF-8 -cp "$CP" -d build/classes src/icu/jiangjiangze/dafeiyunative/*.java
cp plugin.yml build/classes/plugin.yml
jar cf DaFeiYuNative.jar -C build/classes .
cp DaFeiYuNative.jar /opt/mc/paper/plugins/
```
