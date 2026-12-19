#!/usr/bin/env python3
"""Package only reviewed files; never discover or copy user runtime config."""
import hashlib
import pathlib
import sys
import zipfile

ROOT = pathlib.Path(__file__).resolve().parents[1]
JAR = ROOT / "target" / "DaFeiYuNative.jar"
REQUIRED = {
    "plugin.yml",
    "config.yml",
    "icu/jiangjiangze/dafeiyunative/DaFeiYuNativePlugin.class",
}
with zipfile.ZipFile(JAR) as stub:
    missing = REQUIRED.difference(stub.namelist())
    if missing:
        sys.exit("Plugin artifact missing required resources: " + ", ".join(sorted(missing)))
    descriptor = stub.read("plugin.yml").decode()
    if "name: DaFeiYuNative" not in descriptor or "api-version: '1.21'" not in descriptor:
        sys.exit("Plugin descriptor does not match expected Paper plugin.")
    if "allow-world-mutations: false" not in stub.read("config.yml").decode():
        sys.exit("Packaged default must disable world mutations.")
out = ROOT / "dist"
out.mkdir(exist_ok=True)
artifact = out / "DaFeiYuNative-Paper-1.21.6.zip"
with zipfile.ZipFile(artifact, "w", compression=zipfile.ZIP_DEFLATED) as z:
    for source, name in [(JAR, "plugins/DaFeiYuNative.jar"),
                         (ROOT / "config.yml", "examples/DaFeiYuNative/config.yml"),
                         (ROOT.parents[1] / "docs" / "PAPER-NATIVE-INSTALL.md", "INSTALL.md"),
                         (ROOT.parents[1] / "LICENSE", "LICENSE"),
                         (ROOT.parents[1] / "NOTICE", "NOTICE")]:
        info = zipfile.ZipInfo(name, (2026, 1, 1, 0, 0, 0))
        info.external_attr = 0o100644 << 16
        info.compress_type = zipfile.ZIP_DEFLATED
        z.writestr(info, source.read_bytes())
digest = hashlib.sha256(artifact.read_bytes()).hexdigest()
(out / f"{artifact.name}.sha256").write_text(f"{digest}  {artifact.name}\n", encoding="ascii")
print(f"{artifact}  {digest}")

repo = ROOT.parents[1]
sidecar = out / "DaFeiYuNative-Brain.zip"
with zipfile.ZipFile(sidecar, "w", compression=zipfile.ZIP_DEFLATED) as z:
    for name in ("LICENSE", "NOTICE", "next/brain-native/README.md",
                 "next/brain-native/brain_native.mjs", "next/brain-native/native-brain.env.example",
                 "next/brain-v7/mc_memory_store.mjs"):
        info = zipfile.ZipInfo(name, (2026, 1, 1, 0, 0, 0))
        info.external_attr = 0o100644 << 16
        info.compress_type = zipfile.ZIP_DEFLATED
        z.writestr(info, (repo / name).read_bytes())
digest = hashlib.sha256(sidecar.read_bytes()).hexdigest()
(out / f"{sidecar.name}.sha256").write_text(f"{digest}  {sidecar.name}\n", encoding="ascii")
print(f"{sidecar}  {digest}")
