# `libs/rune` — DerpL Linux Port of Rune

This package is a native DerpL Linux port of **[anomalyco/rune](https://github.com/anomalyco/rune)**, the UI framework created by Anomaly.

## Upstream Attribution & Licenses

- **Upstream project:** [https://github.com/anomalyco/rune](https://github.com/anomalyco/rune) (MIT License)
- **Reference revision:** [`26974aa9e879ee46073ca0c2ca6a2798a5beb0b9`](https://github.com/anomalyco/rune/tree/26974aa9e879ee46073ca0c2ca6a2798a5beb0b9)
- **Verification oracle:** frozen reference output and metadata live in [`tests/rune/golden/26974aa/`](../../tests/rune/golden/26974aa/manifest.json).
- **Embedded font:** [Inter](https://rsms.me/inter/) (SIL Open Font License 1.1), sourced from upstream Rune's assets and embedded with its full license header in [`font_data.derp`](font_data.derp).

## Scope

Pure DerpL (0% Rust) Linux implementation covering:

- Flexbox / CSS Grid layout and styled view tree
- Spring / Bézier motion
- Grapheme-aware UTF-8 and Wayland `zwp_text_input_v3` IME text editing
- FreeType / HarfBuzz / Fontconfig text shaping (embedded Inter + CJK fallback)
- CPU/Pixman and direct `libvulkan` 2D renderers
- Wayland `xdg-shell` windowing and live AT-SPI2 D-Bus accessibility
