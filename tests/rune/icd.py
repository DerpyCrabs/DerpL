"""Driver selection for the isolated Rune fixtures."""
import os
from pathlib import Path


def select_driver(root, env):
    if "VK_DRIVER_FILES" in env:
        return
    for prefix in (root / "target/lavapipe/usr", Path("/usr")):
        driver = prefix / "share/vulkan/icd.d/lvp_icd.json"
        if driver.is_file():
            env["VK_DRIVER_FILES"] = str(driver)
            env["LD_LIBRARY_PATH"] = os.pathsep.join(filter(None, [str(prefix / "lib"), env.get("LD_LIBRARY_PATH")]))
            return


def sanitized(env):
    # Keep LLVM's process-wide caches reachable by LSan through shutdown.
    # Limit the preload to the sanitized client, leaving Sway and D-Bus alone.
    if Path(env.get("VK_DRIVER_FILES", "")).name == "lvp_icd.json":
        preload = os.pathsep.join(filter(None, ["libvulkan_lvp.so", env.get("LD_PRELOAD")]))
        return dict(env, LD_PRELOAD=preload)
    # Keep module names visible at the end of a Vulkan run. Match only
    # the NVIDIA allocations reproduced by vulkan_lifetime.c.
    suppressions = Path(__file__).resolve().with_name("nvidia.lsan")
    options = ":".join(filter(None, [f"suppressions={suppressions}", "print_suppressions=0", env.get("LSAN_OPTIONS")]))
    return dict(env, VK_LOADER_DISABLE_DYNAMIC_LIBRARY_UNLOADING="1", LSAN_OPTIONS=options)


def window_args():
    # A fallback to SHM must fail a run that claims to test Vulkan WSI.
    return ["--vulkan"] if os.environ.get("RUNE_REQUIRE_VULKAN") == "1" else []
