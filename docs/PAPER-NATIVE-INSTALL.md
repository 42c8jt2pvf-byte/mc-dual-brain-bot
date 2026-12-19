# DaFeiYuNative: Paper 1.21.6 server plugin

This is a **Paper server plugin**, not a Forge/Fabric or client-side mod. The
plugin's Paper-managed avatar is not a logged-in player, and it does not depend
on the legacy Mineflayer bot or connect to a different Minecraft server.

## Build and stage

Use **JDK 21**, Maven 3.9+, Bash and Python 3. From the repository root:

```sh
bash next/native-plugin/packaging/package.sh
```

The build produces `next/native-plugin/target/DaFeiYuNative.jar` and a ZIP and SHA-256
sidecar in `next/native-plugin/dist/`. The ZIP contains only the plugin, a
checked-in configuration example, and this guide. It does **not** contain the
optional model sidecar, keys, world/player data, production settings, or service
credentials.

Test on your own idle/staging **Paper 1.21.6** server on Java 21. Back up the Paper
world and plugin folder before installation. Copy the packaged `plugins/DaFeiYuNative.jar`
to your server's `plugins/` directory and start Paper normally. Do not hot-reload
the Java plugin. Existing installations must keep their own data and config;
review rather than replace them with the sample. Newly created config defaults
to **no world mutations**; do not enable world mutations in a shared world
until the ownership/region policy has been reviewed and verified.

## Configure and verify

- Review `plugins/DaFeiYuNative/config.yml` after the first start. The
  `http-port` is a private loopback port (default 38767); check for a conflict.
- Set an explicit `state-file` if desired; ensure its parent is writable by the
  Paper service, and include it in backups.
- Keep `allow-world-mutations: false` for install acceptance. The sample leaves
  `mutation-world` blank. Only consider mutations on an expressly authorized
  disposable world after separately checking player/region protections.
- from the Paper host, use `curl --fail http://127.0.0.1:38767/health` and inspect
  `/state` locally. In game, use `/dafeiyu status` and confirm the visible native
  avatar. A healthy endpoint is not proof of actual actions. Verify a separate
  authorized command and an observable receipt before accepting action behavior.
- Do not expose the body API, action endpoint, event feed, or model credentials
  to the internet. Use loopback or a least-privilege authenticated private route
  and keep credentials out of Git, YAML examples, and release archives.
- The separate Node brain in `next/brain-native` is optional and intentionally
  not started by this package. Follow its deployment/configuration docs and keep
  model credentials in a service-private environment file or a secret manager.
  Start it only after the Paper plugin and request/action policies are verified.

## Rollback

Stop the staging Paper instance normally, restore the previous plugin/config
from backup (or remove only this plugin JAR), and start Paper again. Keep its
state and the world backup until acceptance is complete.

## Optional Node companion archive

`DaFeiYuNative-Brain.zip` is a separately configured optional sidecar; it is not started by Paper. Follow its `next/brain-native/README.md`. Do not publish either localhost control interface.
