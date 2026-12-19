# Optional native brain

Requires Node.js 22.13+ (Node.js 24 LTS recommended) and the separate Paper plugin. Run on the same host as Paper unless you already have a trusted private transport. This process binds its dashboard to localhost. Do not publish dashboard, telemetry, world images or the plugin action API.

1. Copy `next/brain-native/native-brain.env.example` to a private `native-brain.env` outside the repository. Set the private OpenAI-compatible gateway URL (ending in `/v1`), model, and a writable memory directory. Store the gateway key in that private file, never in the install ZIP or repository.
2. From the directory containing `next/`, run `node --env-file=/path/to/native-brain.env next/brain-native/brain_native.mjs`. The plug-in and the brain do not require a separate logged-in Minecraft client.
3. Run only on a server where sharing addressed chat and in-game visual/position context with the configured model is authorized. The optional brain is not auto-started by the plugin. Background model-driven autonomy defaults off. Keep the plugin's world mutations disabled until you have a separate test world and explicit authorization.
4. Check `GET /health` on loopback for service availability. Then explicitly call the NPC by name in the game and confirm what happens. A dashboard queue receipt is distinct from a correlated `action_result`; a result still does not replace visually verifying the game behaviour.

Run `npm run test:native` in the repository to exercise the actual executable against fake local endpoints, with no production credentials.
