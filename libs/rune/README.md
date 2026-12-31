# Rune for DerpL on Linux

This is a native DerpL port of [Rune](https://github.com/anomalyco/rune), created by
Anomaly. The original code is covered by the [Anomaly MIT license](LICENSE-Anomaly).
Rune's embedded [Inter](https://rsms.me/inter/) font and its SIL Open Font
License 1.1 are included in [font_data.derp](font_data.derp). In addition
to the three faces pinned to Anomaly, the port embeds Inter Bold (700)
from DerpUI. To import the 700 face again, run `woff2_decompress` on
DerpUI's `assets/fonts/Inter-Bold.woff2` and pass the resulting TTF to
`pack_assets.py --bold`. The usual `--check` uses the embedded font.

Wayland `Window.present` requests a frame callback. For animation ticks
without a new buffer, call `Window.request_frame` on a mapped window.
Both methods share one pending callback. On completion `frame_pending()`
becomes false and `poll` reports `PlatformEvent.RedrawRequested`.

In automatic mode a Wayland window remembers a failed Vulkan loader or device
probe and uses Pixman for subsequent frames. Surface, swapchain and submission
failures still allow another attempt. Explicit Vulkan requests always probe.
Linux builds require Fontconfig 2.17 or newer. The first fallback lookup loads
one Fontconfig configuration for the process. Each text engine keeps its own
FreeType library, faces and glyph cache.

For a Wayland layer slide, paint the first frame with `LayerSurface.render`.
On each `LayerEvent.Tick`, call `move_to(left, top, animate)` to change the
margins while keeping the displayed pixels. Set `animate` to false on the
last step. Use `render` whenever the size, scale or contents change.

The port defines its own API and performance targets. We consulted the slider, tabs, select,
motion, input, text layout, cursor and Wayland transfer implementations at
[f80b698](https://github.com/anomalyco/rune/tree/f80b6982dee46f375e208f601c5f97de2000d3cb).
The [frozen search example](../../tests/rune/golden/26974aa/manifest.json) records
the older revision that produced those pixels and that tree. Its search field
submits on Enter, so DerpL exposes it as a single-line entry. The comparison
checks this difference explicitly and keeps the original files intact.
[upstream.py](../../tests/rune/upstream.py) exports the exact Anomaly Git
object above into a temporary directory, including its vendor patches. The
search example and lockfile come from DerpL commit
`07a0ea6b58aee9459b875a8c44e899c9005634cc`. The test drops the old static
library target, adds the pinned local rune-kit crate for the mixer and checks
that no other package changed in the lockfile. Cargo builds six examples
locked and offline, including two variants of the search field and a styled label. SDK builds do not need Rust.

With rustc 1.100.1 and Lavapipe, the rebuilt Anomaly example produced the frozen
PNG byte for byte. The test compares the initial state and a click on Search,
paste of `Rune TEST` and Backspace. Both implementations end at `Rune TES`
with a collapsed selection at index 8. It compares all ten layout rectangles,
focus, focus visibility and accessibility. It accounts for the title rename,
the single-line role and different local text-run identifiers. Baseline, text
size and clip trace metadata are outside this comparison. HarfBuzz supplies
fractional advances. FreeType grid-fits the glyph masks before translating
them to quarter-pixel positions. On the frozen initial scene the mean absolute
RGBA channel error was 0.0735 on a 0–255 scale. Alpha matched exactly. Font
edges still differ, with a maximum initial error of 222.

The two additional Rust variants change a single modifier in the temporary
example. The first sets `.single_line()`. Paste includes a tab, CRLF and
Unicode line and paragraph separators. Both searches end at `Rune Тест`
after Backspace, at character 9. Mean absolute RGBA error was 0.1130.
A separate paste of `Луна::Тест` followed by Ctrl+Backspace leaves `Луна::`
at character 6. The live Wayland test deletes the punctuation on the next
Ctrl+Backspace and checks both positions through AT-SPI.
The second gives the multiline field a height of 96. Paste three lines
(`Луна ABCDEF`, `i`, `Луна ABC`) and press Up twice. Both carets return to
character 8 on the first line and expose keyboard focus. DerpL also draws
a two-pixel inset ring on the focused field. The test verifies its physical
width at 2× and checks the content independently of an eight-device-pixel
border band. Mean absolute RGBA error was 1.1252 overall and 0.1576 with
the band excluded from the error sum.

The rows variant also receives three mixed-direction inputs. Twenty pairs
cover Arabic and Hebrew with digits, a Latin prefix, and successive Left,
Right, Ctrl+Left and Ctrl+Right presses. The test converts Anomaly's whole-field
byte selection to Unicode scalar offsets and checks both endpoints in DerpL's
accessibility tree. It also checks the painted caret at the reference location.
The worst field mean absolute RGBA error was 0.4404 out of 255 at 2×.
For `אבג 123 דהו` the first five Right presses visit scalar offsets
10, 9, 8, 7 and 5 from offset 11. The live test checks the reverse trip too.

Paste `File`, a tab, `Name`, a newline and `👩🏿‍🚀 🚀 🇺🇸 👨‍👨‍👦` to exercise
color glyphs. Mean absolute RGBA error inside the field was 0.7167 out of
255. The driver checks their regions and caret separately. A final
variant applies `BODY.italic()` to Luna and leaves Atlas and Terra upright.
Its largest mean channel error in the label crop was 8.113 out of 255.
These comparisons depend on system font coverage and Fontconfig settings.
The test machine selected Liberation Sans for Hebrew, Noto Naskh Arabic
for Arabic and Noto Color Emoji for the pictographs.

### Comparing real applications

The [Anomaly mixer](../../tests/rune/mixer.rs) uses rune-kit Slider, Checkbox,
SegmentedControl in tab mode and Select in field mode. The [DerpL mixer](../../tests/fixtures/rune/client.derp)
uses the same callback for a live Wayland window and a retained embedded
surface. Both start at 320×320 logical pixels, 2× raster scale and 20% volume.
The driver captures fifteen interaction states and eighteen transition frames.
It compares geometry to 0.011 logical pixels including trace rounding. It
checks accessible names, values, active and focused
items, keyboard ring visibility, alpha and per-control pixel errors. Rune's
script clicks the named control. DerpL presses and releases at its logical
center. Each comparison starts fresh and replays its sequence in order.

* Tab then Right sets 21%. A separate click on Mute checks the disabled slider.
* A drag starts five pixels right of the thumb center and moves 100 pixels
  right, ending below the track. Both the held and released states read 70%.
  Escape before release restores 20% without toggling the nearby checkbox.
* Two more Tabs and Right after the volume adjustment select Game.
* Hovering Voice lights the label without moving focus or selection. The
  Anomaly script moves onto empty space. The embedded host sends PointerLeave
  and the live test moves to the compositor's title bar.
* Click Output and choose HDMI. Separately, four Tabs and Down open Output.
  The next Down focuses HDMI with Headphones still selected. Enter accepts
  HDMI and Escape leaves Headphones selected. Both return focus to Output.
* The port uses higher contrast for Mute and the keyboard focus ring. A
  selected option keeps a check and a tinted row while focus moves. On the
  pinned run, mean absolute RGBA errors ranged from 0.358 to 2.538 out of 255.
  While the popup is open Rune omits the background controls from its
  accessible tree. DerpL keeps them disabled. After a pointer open, the first
  Down moves immediately in DerpL. In Rune it first reveals keyboard focus.
  The matched keyboard sequence starts at the closed field.

[workloads.rs](../../tests/rune/workloads.rs) recreates the panel, menu and
tab strip from [bench.derp](../../tests/fixtures/rune_bench/bench.derp).
Each pair compares the initial scene and a click on Terminal at 2×, including
the updated status on the panel, text, rectangles, focus and every button's
pixels. Absolute RGBA error averaged 0.192–0.697 out of 255 per scene. The
narrow Terminal button reached 2.107 when inactive. Text antialiasing differs,
so each button also checks foreground coverage within 15% and glyph bounds
within one physical pixel. Timings below compare two DerpL revisions at 1×.

The mixer binaries also expose `--motion`. The Rust test samples
`rune::Spring` from the last target change. DerpL advances by frame deltas.
Four damping settings follow 20 → 85 → 10 → 50, with 24 samples per target
at 120 Hz and one five-tick gap per segment. Across 288 samples the maximum
absolute position and velocity differences were 0.000016 and 0.000084 units
and units/s respectively.

The 66 paired captures include motion sampled at 60 Hz. A track click changes
20% to 80% and Right selects Game from Music. For both, the accessible state
changes immediately. On frames 1, 2, 4, 7, 10 and 16 the maximum deviation
of the painted thumb center and tab indicator edge from the reference layout
was 0.170 and 0.660 logical pixels respectively. The test also checks the
changing label ink. The last six frames follow the 100 ms ease-out after
leaving Voice. Each tick checks the retained Pixman output against a fresh
render. Anomaly advances one interval on its event frame. DerpL samples the
time supplied by the host, so the first sample follows the event by one
interval. None of these timings include physical input latency.

Set `RUNE_COMPARISON_DIR` with `RUNE_UPSTREAM` to retain paired PNGs. Anomaly
is on the left for search, mixer and menu, and on top for the wide strips.
The driver also saves separate PNGs, event scripts and JSON traces. Omit the
output directory to keep the run temporary.

## Hosting a scene

Use `run` with `Mode.Window` for an xdg-shell window. The Linux backend handles
Wayland input, text-input-v3, AT-SPI2, clipboard and presentation. `WindowWith`
can require Pixman or Vulkan. The automatic backend can fall back to Pixman.

For a host driving its own event loop, `platform_wayland.Window.open_dialog(
title, width, height, app_id, parent, modal, min_width, min_height)` opens
a resizable xdg-shell toplevel and requests server decorations. All sizes
use logical pixels. Each minimum can be zero to leave that axis unrestricted.
Negative minima and nonpositive initial sizes return `PlatformError.Invalid`.
The initial size respects the minima when the compositor leaves sizing to
the application. Handle subsequent `PlatformEvent.Resize` events as usual.

Use an empty parent for a standalone window or pass a `wayland:HANDLE`
exported by the parent via xdg-foreign v2. Rune imports it before the first
surface commit. An unsupported parent kind, a missing importer or a revoked
export leaves the window usable independently. With `modal` enabled, Rune
also sends the xdg-dialog modal hint when available. The parent application
remains responsible for its own event filtering.

`window.watch_lifetime(fd)` borrows a dedicated descriptor. The first
readable event or peer disconnect delivers `PlatformEvent.CloseRequested`
and disarms the watch. Rune leaves the data and descriptor with the caller.
Keep the descriptor open until the event, window disposal or an explicit
`window.watch_lifetime(-1i32)`. The extra wake and accessibility watches
remain independent.

A long-lived host can call `rune.prewarm_fonts()` before opening a window.
It returns `Result[FontLease, FontError]`. Keep the lease while the host
needs all four decoded Inter weights and the Fontconfig configuration.
Call `(move lease).dispose()` on shutdown. The last lease or text engine
to close releases the shared font data. Each engine owns its native faces.

`rune.prewarm_vulkan()` returns a success flag. Use
`rune.prewarm_vulkan_wayland()` to also prime Wayland WSI swapchain creation
and the first GPU submit on a roleless `wl_surface`. Both calls can be
repeated. Compatible windows share shaders, layouts, a sampler
and one render pass and pipeline per swapchain format. Call
`rune.release_prewarm_vulkan()` once at host shutdown. The device stays alive
until the last shared window closes and the host releases its reference.
If a surface needs a different queue or device, Rune opens it independently.

Windows and embedded surfaces share one monotonic wake timer per surface.
Call `Frame.arm(now, Some(deadline))` with an absolute instant. Rune keeps
the earliest deadline across the entire input batch, including `Event.Poll`,
and any earlier wake still pending from a previous batch. A batch with no
calls leaves the timer unchanged. A batch with only `arm(now, None)` calls
cancels it. When `TimerDue` consumes the previous wake, requests made in that
same batch still apply. In `Poll`, process due work and request the next
deadline for each active source. Rune stores only the earliest wake.

For a shell that already owns its surfaces, create one `Surface::[Model].new(size,
scale, dispatch)` per pane. The callback has the same signature as for a window.
It can build a new tree or leave the previous tree intact after startup. The
host owns the model, event loop and presentation. No Wayland connection or
toplevel is created by `Surface`.

1. Call `update(inout model, events, bytes, now)` once with an empty batch to
   lay out the first frame. Supply a nondecreasing `std.core.time.Instant`
   per surface. Equal timestamps are valid for batched input. Use logical
   coordinates, including in pointer events.
   Text ranges are UTF-8 byte offsets into the supplied batch. Deliver
   `PlatformEvent.Resize(size, scale)` when the logical size or scale changes.
   For Wayland keyboard events use `rune.platform_wayland.editor_shortcut(evdev, keysym, mods)`
   to normalize Ctrl editing shortcuts on non-Latin layouts. Pass the Linux
   evdev code (XKB code minus 8) and preserve the original text bytes.
2. Forward input and focus changes. Send `PlatformEvent.PointerLeave` when
   the pointer leaves the pane. Capture continues across a leave. Use
   `PlatformEvent.PointerCancel` when a device disappears mid-gesture.
   This restores a dragged slider's initial value and clears capture.
   Monitor `wake_fd()` and `deadline()` and deliver `Wake` and `TimerDue`. Read `cursor()`, `ime`, `drop_types()` and any
   clipboard, drag, resize or fullscreen request before the next update.
   Use `Frame.cursor` with `CursorShape.ZoomIn`, `Grab`, and `Grabbing` for
   zoomable content, an idle pan target, and an active drag respectively.
   Restore `Default` when the pointer leaves the target.
   `Frame.set_fullscreen(enabled)` asks the Wayland compositor to change the
   toplevel state. Embedded hosts read `Surface.fullscreen_request()` for
   the same request and deliver any resulting resize. The host routes
   these to its own seat and can export `snapshot(title)` to its accessibility
   service. For a `paste_request()`, deliver `PlatformEvent.Paste(id, range)`
   using the requested ID. A late reply for another editor is discarded.
   The host owns the policy for accepting external drops.
3. When update returns true, use `pixels()` for an owned premultiplied ARGB
   buffer, or `frame` for scoped access to drawing commands, damage, text runs
   and image bytes. Call `presented()` only after accepting the frame. Retry a
   busy submission through `frame` or `pixels` before acknowledging it.
4. While `animating()` is true, schedule the next display frame and call
   `update` with its timestamp, even if the input batch is empty. Reserve
   `RedrawRequested` for invalidation as it forces a full repaint. Stop
   scheduling ticks when the surface settles. Normal timers remain independent.
5. Stop dispatching after `closed()` and dispose the surface. Worker wake handles
   own duplicate descriptors. Dispose those separately.

For repeated CPU presentation, keep the first pixel buffer and call
`buffer.update(frame, inout engine, bytes)` inside each subsequent `frame`
callback. Hosts that also invalidate a native widget can call
`buffer.update_with_damage(frame, inout engine, bytes)` to get the repainted
region in physical pixels. Use one buffer per surface and update it for every acknowledged
frame. Start again with `pixels()` if the host discards or changes the buffer.
An update replaces the allocation on resize. Scaling and invalidation trigger
a full repaint. Both renderers round physical dimensions up and limit the
rounded area to 16,777,216 pixels. The Wayland SHM host tracks damage separately
for each of two slots and writes only to released slots. It combines aligned
damage rectangles across narrow gutters so a row of animated tiles can be
repainted in one pass. See the executable
[editing fixture](../../tests/fixtures/rune/client.derp) for the retained path.

For incremental RGBA8 drawing, create a `rune.render_vulkan.RasterSurface`
with `new()`, then call `reset(size, opaque)` on a hardware device.
Live raster surfaces share one Vulkan device and RGBA8 pipeline. Each
owns its attachment, command pool, fence and mapped storage. Disposing
the last surface releases the shared device independently of windows.
Each reset clears the attachment and discards pending draws. `fill` and
`triangle` accept linear colors and use source-over or destination-out.
`clear` replaces a rectangle with packed RGBA bytes.
`upload_rgba(bytes, stride, flip)` replaces the whole image through a
Vulkan buffer transfer. The stride counts bytes, the last row needs no
padding and `flip` reverses the input row order. `read(inout bytes)`
submits pending draws, waits and returns the raw attachment in top-down
row order. Alpha conversion belongs to the caller. Dispose the surface
when finished.

`draw_webgl(vert, frag, vertices, indices, uniforms, attributes, count, mode, viewport, scissor, opaque)`
accepts trusted Vulkan 1.1 SPIR-V from a shader compiler. Both modules must
use `main`, no push constants, and Vulkan clip depth. An optional uniform
buffer at set 0 binding 0 is visible to both stages. Supply its complete
std140 bytes in multiples of 16 up to 16 KiB, or an empty slice for
descriptor-free shaders. The fragment shader writes color at location zero. Each vertex packs
one float32 vec4 per consecutive location starting at zero, up to 16.
Pass an empty index slice to draw consecutive vertices, or exactly `count`
little-endian uint16 indices for indexed drawing without primitive restart.
Modes 0 through 6 draw points, lines, a line loop, a line strip, triangles,
a triangle strip and a triangle fan. Point shaders must write gl_PointSize.
Both rectangles use lower-left x, y, width and height. Clip the scissor to
the attachment before calling. Opaque draws preserve the attachment alpha.
The call waits for completion and returns false on invalid draw parameters
or Vulkan errors. It does not validate arbitrary SPIR-V binaries.

For owned GPU snapshots, keep a `rune.render_vulkan.Offscreen.new()` and
call `renderer.readback(frame, inout engine, bytes)` from the frame callback.
For time-sensitive hosts, `renderer.prepare(viewport, scale)` can open the
device and allocate the target before the first frame. It submits no work.
`readback` returns an owned vector of straight RGBA bytes. Dispose each result and
eventually the renderer. The device, pipeline and staging allocation survive
across frames, including resizes. Readback waits for the GPU and copies to the
CPU. The BGRA8 conversion swaps red and blue in blocks of eight opaque pixels.
Partial alpha uses rounded division per channel, and zero alpha skips division.
Between independent sessions, `renderer.clear_scene()` releases textures,
glyphs, layers, staging memory and the previous target. The next frame uses the
same device and pipelines. The host owns the text engine and any readback results
and disposes them separately.

For direct presentation to a Wayland surface already owned by a host,
use one `rune.render_vulkan.Swapchain.new()` per surface. Supply the same
display and surface to `present` each time. For event loops use `try_present`
to poll the previous submission fence and acquire an image without waiting
on steady-state frames. On `Ok(false)` keep the damage pending and schedule
a retry even if there is no more input. Creation and resize are synchronous. The host manages configure events,
scaling and frame callbacks. Dispose the swapchain before destroying either
Wayland object. Neither renderer creates a toplevel. There is no API for
recording into a caller's Vulkan device or command buffer.

`UiStyle.sticky_top` pins a child at the given offset from the nearest
scroll viewport until the bottom of its parent pushes it away. Paint order
is unchanged. Declare a floating header after the content it covers.

`UiStyle.radii` overrides the uniform radius. `clip` limits children to the
rectangular bounds. A linear `gradient` uses logical coordinates relative to
the element and draws over the background. Outer shadows draw first and exclude
the rounded interior even with a transparent fill. Inset
shadows draw over the fill and image, under the border and text. Pixman uses
three box passes with a per-pass radius capped at 256 device pixels. Vulkan
approximates a Gaussian, so the two blur profiles differ. Gradients interpolate
in linear light. Both renderers normally composite premultiplied, encoded sRGB
like Anomaly's UNORM blend target. Wayland surfaces offering only hardware
sRGB formats keep linear blending and can produce brighter translucent edges.
The tests cover UNORM, not that fallback or wide-gamut surfaces.

Use `hover_ms` and `hover_bezier` to transition button colors. The four control coordinates must be in [0, 1] and default to [0.2, 0.8, 0.2, 1]. Set `animate_hover_text` to include labels and tinted icons.

Set `UiStyle.image_tint` to an RGBA multiplier for an image or sequence. White icons with transparent backgrounds take the tint color. A tinted image directly inside a button follows its `hover_fg_rgba` like a label. Untinted images retain their own colors on hover.

Pixman reads straight sRGB image bytes directly. Untinted, pixel-aligned
images at native size use clipped source rows with the supplied stride.
Retained images and images larger than 1024 pixels on either axis use bilinear sampling with clamped edges. The shared glyph atlas keeps nearest sampling to avoid bleeding across entries.
Use `UiStyle { image_cover: true, ..default }` for a thumbnail that fills its box. Rune crops around the center after rotation and shares the original image with the full-size view.
Opacity ramps with constant RGB encode the color once per command.

See [embedded_slider and embedded_text_selection](rune_tests.derp) for executable
examples. Text uses FreeType, HarfBuzz, FriBidi, Fontconfig and embedded Inter.
`UiStyle.italic` applies to styled text and control labels. Inter uses a synthetic
oblique. Fontconfig fallbacks prefer the requested weight and slant. Outlines
use single-channel coverage. Color bitmaps are decoded from premultiplied BGRA,
resampled with `image.resize_rgba` and cached as straight RGBA. The cache's
8 MiB limit counts all four channels. `GlyphBitmap.pitch` counts bytes per row
of `pixels`. A missing character uses Inter's .notdef glyph and keeps its
original bytes for editing and copying. The first fallback search retains the
union of Fontconfig character sets for this engine. A scalar outside that set
skips sorting the system fonts again. The proportional text style shapes
a tab as one space. Fixed-column tab stops are outside this style.

The first strong character outside isolates sets the base direction for the
whole field. `unicode.BidiParagraph` resolves levels per LF-delimited paragraph.
Shape in logical order by face and level, then apply FriBidi's line reordering
to complete HarfBuzz clusters after wrapping. Lines with a right-to-left base
align to the right of a definite width. Clusters retain logical UTF-8 ranges.
Use their coordinates for selection and `caret_x` for the primary caret.
Left and Right follow visual stops, including Ctrl or Alt word motion.
Backspace and Delete operate in logical order.

Single-line fields scroll horizontally. Incoming edits strip C0 and C1
controls, DEL and Unicode line and paragraph separators. Multiline fields
keep tabs, fold CRLF to LF, wrap and reveal the caret. Empty IME commits
and filtered pastes preserve the selection and undo history. Return and Escape
belong to the IME during composition. Model-supplied values are authoritative.

Pointer selection, Home, End, Up and Down use the shaped visual lines.
Double-click selects a Unicode word and triple-click selects the visual line.
Dragging extends the selection by words or lines. For fields such as an
address bar, `UiStyle.select_all_on_double_click` selects the entire value
on the second click. Set `UiStyle.select_all_on_click` on an idle field to
select the full value on primary press and keep it through release. Clear
the option in the editing state to allow ordinary caret placement.
Up and Down keep the original horizontal position through shorter lines.
At a soft wrap the caret can stay on the preceding line's trailing edge.
Ctrl+Home and Ctrl+End reach the document boundaries. Hold Shift to extend
the selection. Ctrl or Alt with Backspace or Delete erases by word. The
word commands use libunibreak on the current line and utf8proc categories
to group punctuation and spaces. Dictionary segmentation, fallback font
selection, nested isolates and line breaking can differ from Anomaly. The
tests cover a single isolate and mixed-direction soft wraps, without exhaustive
Unicode conformance testing. For direct `TextEditor` calls supply a matching
`TextRun` to `visual`, `line_edge` and `move_vertical`. Use `hit_test` followed
by `seek_line` for pointer placement. Pass the word flag to `erase`.

Send `FocusChanged` when switching panes. An inactive pane retains its editing position, hides
the caret and focus ring, disables IME, and ignores delayed keys and commits.
The painted stem is 80% of line height. IME receives the full line box.

## Controls and transfers

Use `Frame.accessible_description(target, text)` after emitting a control in the same frame to add supporting information for screen readers. Rune copies the UTF-8 text. It leaves the control name, displayed text and value intact. The description appears in snapshots and AT-SPI Description, with a property change when it changes.

Use `Frame.separator_begin(target, name, vertical, pixels, style, hover)` and `end()` for a pane divider. Pass a `Slider` range in logical pixels for a resizable pane or `None` for a divider with no numeric value. Handle pointer and keyboard gestures in your model and apply `Event.Slide` commits from AT-SPI. The range is independent of the divider’s hit area.

A slider is controlled by the application. Give it a registered target, a
nonempty accessible name and a finite range from `rune.slider`.

```derp
try f.slider(s.volume, "Volume", Slider {
    value: s.level, maximum: 100.0f32, step: 1.0f32, ..default
}, UiStyle {width: 218.0f32, ..default});
```

Handle `Event.Slide(change)` for that target and draw with `change.value`.
Preview updates are coalesced by value. Commit ends a pointer gesture or
reports a keyboard or AT-SPI adjustment. Cancel restores the starting value on
Escape or focus loss. A zero step permits continuous dragging. Home and End
reach the limits even when the last step is short. Reversing the track also
reverses horizontal arrow keys. Checkboxes expose their checked state.

A horizontal `f.tabs` list needs a valid active index. Tab enters at that
index and then leaves the group. Left and Right cycle within the list. Home
and End move to the first and last tab. Update the active index in response to
`Event.Press(tab_id(target, index))`. The list and selection are exposed through
AT-SPI. A fixed width shares space equally between tabs.

For tabs with icons or individual widths use `f.tab_list_begin` with
`f.tab_begin` children and close each with `f.end()`. Supply one selected
tab and handle its peers' own target IDs on press. The list and the tabs
take accessible names. `UiStyle.absolute` places a child relative to its
parent content box without reserving flex space. An embedded surface can
measure a `TextRequest` with `text_size` between presentations, using the
same fonts as its next frame. Finish the current frame before measuring.
Use `UiStyle.strikethrough` on a label to cross out each shaped line.
An input with an explicit focus colour shows its border on pointer focus too.
Pass the same ordered UTF-8 byte ranges as `TextRequest.spans` for direct measurement, or `[]` for plain text. Bold, italic, monospace, explicit `TextSpan.weight` and `pad_x` affect shaping and wrapping. Explicit weight takes precedence over bold. Set `TextSpan.font_size` to a positive logical size for a run with its own glyph size and advances. The surrounding label sets the common baseline and line height. Use `TextSpan.baseline_shift` in logical pixels to raise glyphs for superscripts (positive) or lower them for subscripts (negative). The shift preserves advances, line breaks and selection intervals. Padding belongs to the first and last logical clusters so it participates in pointer hits and selection. Use `radius` to round contiguous background fragments and `background_height` to center a shorter background inside the line. Set `join_previous` on successive parts of one styled range with matching decoration and tag to share outer padding, background and hover across font changes. Paint and interaction attributes do not affect advances.

Use `Frame.label_spans(text, spans, style)` for colored, bold, italic, underlined or struck-through ranges
within a single shaped label. Supply ordered, non-overlapping `TextSpan` ranges
with UTF-8 byte boundaries and an exclusive end. Set `background` to an
sRGB RGBA color to highlight a range across wrapped lines. The default
is transparent. Set `hover_background` to replace the fill under the pointer,
including horizontal padding. Only the hovered visual fragment changes,
even when multiple spans share a tag. Zero keeps the normal background. Set `TextSpan.hover_ms` for a CSS ease transition on entry and exit. It defaults to zero and respects reduced motion.

`UiStyle.ellipsis: true` shortens a label to one line at a grapheme boundary.
Set `ellipsis_tail` to the number of trailing graphemes to keep after the
ellipsis when space permits. The visible prefix and suffix retain their
fonts, colors, decorations and pointer tags. The inserted ellipsis uses the
label's base style and has no pointer tag. A positive `line_clamp` takes
precedence and uses end truncation on the last line.

Text engine clients can call `MeasuredText.source_byte(cluster.start_byte)`
to find the corresponding UTF-8 byte in the original label. It returns
`None` for the inserted ellipsis. Cluster and line offsets themselves
refer to the displayed text.

`Frame.pointer_span_bounds()` gives the logical window rectangle of the hovered line fragment of a styled span, or `None` outside it.
`Frame.pointer_span()` returns the tag under the pointer during Hover,
PointerDown and PointerUp, or zero outside a tagged cluster.
Call `Frame.blur()` to clear the current focus, for example on a click in a blank area.
In `Event.KeyDown`, `Frame.focus_on_typing(target)` lets a visible, enabled input
receive the first printable key when nothing has focus. It skips space, control
characters and Ctrl, Alt or Super combinations. Modal focus restrictions apply.

Call `Frame.consume_key()` in `Event.KeyDown` to skip the default action for
that key, for example to submit on Return in a multiline editor while leaving
Shift+Return to insert a newline. IME preedit retains priority.
A discrete Wayland wheel detent moves 120 surface pixels. High-resolution
wheel deltas preserve fractional detents. Rune divides pointer coordinates
and both scroll deltas by UI zoom before dispatch, so zooming changes how
many content pixels a step covers while preserving its on-screen distance.
`Frame.pointer_mods()` returns modifiers for Wayland `Hover`, `PointerDown`, `PointerUp` and
`Wheel`. Synthetic `PointerMove` reports `None`, while `PointerMotion` carries a modifier snapshot. During a pointer-generated `Press` it returns
the release modifiers. Keyboard and accessibility actions return `None`.
`Frame.focused_id()` returns the focus at dispatch entry. Read it on `Event.Poll`
to style related controls after keyboard navigation. A call to `Frame.focus(target)`
takes effect when the new tree is committed.

Call `Frame.reveal(target)` once to scroll the nearest edges of a selection into view
without moving keyboard focus. A subsequent manual scroll is preserved. Virtual
lists still need the caller to materialize the selected row.

Use `Surface.focused_id()` to anchor a keyboard context menu to the focused
control via `Surface.bounds(id)`. It returns `None` if there is no focus.
After a popup closes, call `Surface.set_focus_visible(true)` between frames
to show the existing keyboard focus without moving it. Use false when the
pointer takes over. `UiStyle.focus_width` defaults to two logical pixels.

Use `Frame.named_input` for a single-line field with a persistent accessible
name, a separate placeholder and an optional Unicode scalar limit on edits.
The limit applies to the inserted part after filtering and retains the
unselected suffix. Controlled values remain the caller's responsibility.
Set `UiStyle.placeholder_rgba` for the hint. An explicit `focus_rgba` also
shows the input border on pointer focus. Set `shadow_on_focus` to use the
shadow only while focused. `strikethrough` draws a line through each shaped
line of a label.

Call `Frame.retain_multiline_input(target, text)` in place of a temporarily hidden multiline field to keep its selection and undo history while its controlled text stays unchanged. The retained field takes no flow space and cannot receive focus or input. `Frame.key_repeat()` is true only during a repeated key-down event. Use it to avoid toggling modes repeatedly while a shortcut is held.

`f.input_selection(editor)` reads the ordered UTF-8 byte offsets from the committed input, even while another control has focus. Password fields and disabled or missing inputs return `None`.

For a search shortcut, call `f.consume_key(); f.focus(search); try f.select_all(search);`
inside `Event.KeyDown` before rebuilding the view. The input must already
exist and be active in the committed tree. Otherwise Rune returns
`UiError.Invalid`. On successful dispatch, the last selection request
selects the final input text as Ctrl+A would, including when the handler
only changes focus and returns without rebuilding. It sends no
`Event.Input` and does not move focus on its own.

For an emoji picker or toolbar, call
`try f.replace_selection(editor, symbol, inout value)` once per dispatch.
`Frame.replace_range(target, start, end, text, inout value)` uses the same transaction with an explicit half-open UTF-8 byte range. Both offsets must fall on character boundaries. Invalid ranges return `UiError.Invalid` before changing the output or editor.
The editor may have lost focus to another control. Rune uses the retained
selection, filters the inserted UTF-8 as for a paste, and writes the full
result into the caller's `StrBuf`. Rebuild the same input with that value
during this dispatch. Rune puts the caret after the insertion and records
a separate undo step. Call `f.focus(editor)` to return keyboard focus.
The operation sends no `Event.Input`. It rejects passwords, disabled or
missing inputs and invalid UTF-8 with `UiError.Invalid`. A second staged
replacement returns `UiError.Duplicate`. A discarded frame leaves the
editor unchanged. The caller owns the preview in `value`.

`Frame.password_input` takes a target, accessible name, controlled text,
disabled flag and style. The owner receives the text in `Event.Input` and
should clear it after submission or dismissal. Rune shows bullets and
omits the value from accessibility snapshots, clipboard copy, undo history
and IME surrounding text. These measures do not guarantee memory erasure.

Ordinary scroll views reveal keyboard and programmatic focus and preserve subsequent manual scrolling. Pressing a partially visible button with the pointer keeps the scroll offset stable through release.
Set `UiStyle.scrollbar_rgba` on a vertical scroll view to draw a draggable
thumb when the content overflows. Children are clipped inside the padding
and outside the 11 logical pixel track. Allow for that track when sizing
fixed-width children. Set `overlay_scrollbar: true` to let rows extend
under a translucent thumb. In both modes the track handles pointer presses
before the rows beneath it. Dragging across a row never activates it.
The application controls virtual list offsets.
Call `Frame.scroll_to(target, offset)` after building a regular scroll container in the same frame to set its vertical position. Layout clamps the offset to the available range. Virtual lists use their own offset argument.

`Frame.scroll_position(target)` reads the vertical offset and limit in logical pixels
from the committed scroll container, including input processed before dispatch.
It returns `None` for missing targets and other node kinds. To reveal a group
without adding a button or a tab stop, use `Frame.anchor_begin(target, style)`,
close it with `Frame.end()` and call `Frame.reveal(target)`.

### Variable-height rows inside a scroll view

For an embedded `Surface`, keep a `rune.LazyList.new()` in the model and
dispose it with the model. The list shares a vertical scroll view with
other content. It reserves space for skipped rows and returns the indices
to render. A row is one direct child of the section. Use a stable target
for the section and a separate target for each row that needs measurement.

```derp
// Inside the scroll view, once per rebuild. All sizes are logical pixels.
try s.rows.prepare(count, width, 24.0f32, 8.0f32);
if count > 0usize {
    let (first, stop) = try s.rows.begin(f, s.scroll, s.section, 0usize, count, 64.0f32);
    for i in first..stop {
        let target = s.targets[i];
        try s.rows.track(i, target);
        try f.anchor_begin(target, UiStyle {width: width, ..default});
        try draw_row(f, i);
        try f.end();
    }
    try s.rows.end(f);
}
```

The example estimates 24 pixels per row with an 8 pixel gap and renders
64 extra pixels on each side. Call `begin` and `end` again for other
nonempty sections of the same index space. Rows of the estimated height
can skip `track`. Call `invalidate(i)` when a row collapses back to that
height. Appending rows preserves the cache. Call `clear()` before
reordering or replacing the data.

After `Surface.update`, check `s.rows.relayout(pane)` before taking pixels.
When true, rebuild the view with the new measurements and scroll position.
This also covers scrollbar jumps into previously skipped rows.
For a standalone list of fixed-height rows with an application-controlled
offset, use `visible_range` and `Frame.virtual_list_begin`.

For a clipped panel, `Frame.layer_begin(target, style, opacity, inert)` applies
opacity in [0, 1] to the composed subtree including its shadow. Close with
`Frame.end()`. Descendant overlays remain separate. Use `inert` to stop hit
testing during exit. Intermediate frames use a bounded Pixman surface for
both renderers. At full opacity the subtree draws directly. Read
`Frame.motion_reduced()` before starting an application-driven transition.

```derp
try f.select(s.output, "Output", Some(s.channel), s.open, channels[..],
    UiStyle {width: 218.0f32, ..default});
```

The application owns the open flag and selected index. Pass `None` to use the
field name as a placeholder. An open list needs at least one entry. Use
`Event.Press(target.id())` to open it, `Event.Press(option_id(target, i))`
to accept index i and close, and `Event.Dismiss(target.id())` to close without
changing the choice. Indexing distinguishes repeated labels. AT-SPI keeps
the field name stable and exposes its value as the description. Arrow keys
move focus inside the list, Home and End reach the extremes, and Space or
Enter accepts. Escape or an outside press restores focus. Tab and Shift+Tab
close and continue traversal. Generic popovers also send Dismiss on Escape
or an outside press, with the anchor ID or zero for an unanchored modal.

A modal with a built-in title defaults to a 12 px gap. With an empty title, `modal_begin` preserves `UiStyle.gap`, including zero, so a custom header, divider and content can touch.

Set `UiStyle.center_text` to center each line in a label’s content box. Link targets and decorations follow the glyphs.
Use `auto_start` and `auto_end` on a flex child to share positive free space along the main axis. Both together center a single child in the remaining space.

Labels with `clip: true` intersect their own bounds with the inherited clip. `UiStyle.line_clamp` limits wrapped labels to the specified number of lines, with an ellipsis at a grapheme boundary on overflow. Zero disables the limit.

`UiStyle.align` values 0, 1, 2 and 3 select start, center, end and stretch on the cross axis. Stretch sizes automatic dimensions to the flex line. `justify: 3u8` distributes space between items on the main axis.

Set `UiStyle.padding` to `Some(Edges { ... })` to override widget padding on all four sides. Explicit zero edges are preserved on modals, selects, multiline inputs and tooltips.

Use `UiStyle { image_contain: true, ..default }` to center an entire image at its original aspect ratio after rotation. The uncovered area shows the box background. The corner radius and shadow apply to the full box. Zoom magnifies the centered image while preserving the box. Setting both `image_cover` and `image_contain` is invalid.
Use `UiStyle.image_zoom` (default 1, minimum 1) to magnify the center of an image after cover cropping and rotation. The bounds, corner radii and hit area stay fixed.

Set `UiStyle.backdrop_blur` to a sigma of 0–64 logical pixels for a translucent control over an image. The filter samples behind the control and respects its corner radii.

Use `f.blur_begin(style, sigma)` with `clip: true` to blur a bounded group independently of the viewport backdrop. Close with `f.end()`. The group is filtered before later overlays are painted. Its corner radii mask the result. Sigma ranges from 0 (unfiltered) through 64 logical pixels. Rune caches the most recent filtered group until it leaves the scene.

Call `f.modal_backdrop(rgba, sigma)` while building a frame to tint the
viewport behind its overlays. The blur precedes the straight sRGB tint.
Sigma is in logical pixels, from 0 (tint only) through 64. Three box
passes approximate a Gaussian at device scale, capped at radius 127.
Each pass rounds the premultiplied channels to the nearest byte and
extends the outermost pixels beyond the bounds.
Rune rasterizes the underlying content on the CPU and retains one
filtered image for both Pixman and Vulkan. Overlay changes reuse that
image when background commands, glyphs and retained images match.
Inline image bytes require a fresh capture. Omit the call when closing
the dialog.

Use `f.context_menu(anchor, style)` for a column of actions. Setting
`UiStyle.absolute` places it at the given surface coordinates, clamped to
the viewport. Otherwise it opens by the anchor. In either case the anchor
identifies the dismissal target. Up and Down wrap among enabled buttons
and Home and End reach the first and last item, also in submenus.

Inside a popover, call `f.submenu(anchor, style)` after its anchor button
and close the branch with `f.end()`. The submenu opens against the right
edge of the button and flips left when space runs out. Tall menus scroll
with the wheel or keyboard focus. Escape returns focus to the anchor and
sends `Event.Dismiss(anchor.id())`. Remove that branch on dismissal.
Moving to a sibling row dismisses the branch before delivering its hover
or click. An outside click dismisses both levels without pressing a
background control. See `nested_submenu` in [rune_tests.derp](rune_tests.derp).

The list paints above later siblings, fits above or below the field and
scrolls on keyboard navigation or wheel input. Items are materialized eagerly.
AT-SPI actions address controls by ID, including clipped options. EditableText
uses character positions and a UTF-8 byte count for insertion. A byte count
that splits a character is rejected. Undo restores the previous selection.

For a surface owned by another process, call `snapshot.write_bytes(inout buffer)`
when its tree changes. This replaces the contents of a reusable `StrBuf` with
the redacted text, semantic nodes and element traces. Publish only on success.
`rune.a11y.read_snapshot(bytes)` returns an owned snapshot or `None` on an
incompatible version, invalid tree or allocation failure. The receiver can
release the input bytes immediately. The binary format uses 32-bit lengths and
offsets and 64-bit node IDs. Bump the wire version when changing field order,
field types or enum order.

The window driver uses Wayland frame callbacks and a monotonic clock. Pure
animation frames skip application polling, layout and accessibility publication.
The embedded update still sends Poll. Call `f.reduced_motion(true)` to snap
transitions to their targets on this surface. This setting persists until
changed by the application. For dynamic lists, `Frame.select_ranges` accepts
one UTF-8 byte slice and a slice of `ByteRange` entries. Its last parameter
is `None` for standard options or `Some(SelectMenu{...})` for a distinct popup
and wrapped rows. With `align_current`, the current row overlaps the field
and the list stays inside the viewport as keyboard focus moves. The frame copies
the labels. Keep their order stable while the picker is open. A slider's
`thumb_size` (18 logical pixels by default) controls both the painted diameter
and the pointer travel. `accent_rgba` overrides its filled track colour.
Slider and tab positions use a 0.25 s critically
damped spring. Dragging follows the pointer directly, including a second
grab during a transition. A resize of the control snaps to its new geometry.
Default tab text animates selection in Oklab and blends hover in linear light.
An explicit non-white foreground stays fixed. Styled buttons keep their
application-defined fill. Default buttons and picker rows highlight on hover.

`UiStyle.hover_border_rgba` and `hover_fg_rgba` set the button border and direct label colors on hover.
For `hover_button_begin` and `hover_group_begin`, `hover_ms` animates the fill and border
in premultiplied sRGB using cubic-bezier(.2,.8,.2,1). Direct button labels opt in
with `animate_hover_text`. Zero duration and reduced motion apply changes immediately.
They replace the default highlight and work with `Frame.hover_button_begin` for custom background fills.
Disabled buttons retain their base colors.

`Frame.hover_group_begin(style, hover)` opens a styled group whose background
changes to the supplied RGBA fill while the pointer is over the group or a
child control. Close it with `Frame.end()`. The group has no target, takes
no focus and leaves clicks to its children. The fill respects clipping and
the active modal layer. Moving the pointer alone requires no layout rebuild.

The motion API supports springs, steps, piecewise stops and cubic Bézier curves.
When a Bézier endpoint has zero derivatives on both axes, the port uses the
first nonzero coefficient to recover the limiting slope. A linear curve keeps
unit velocity. Vertical endpoint tangents use a finite signed slope of 1000.

Drops are opt-in. Call `f.accept_drops(DropTypes {text: true, uris: true})` to
enable both formats on a surface. Handle `DragOver`, `DragLeave` and `Drop`.
A target ID of zero denotes background. URI lists are raw UTF-8
`text/uri-list` data. The application decides which URIs to use. To send a copy,
call `f.start_drag(kind, bytes)` during a left-button gesture and handle
`DragFinished`. Outbound DnD needs wl_data_device_manager v3. Move, arbitrary
binary data and custom drag icons are outside the current contract.

Clipboard and drag transfers have separate nonblocking readers and writers.
Each allows one in-flight request per direction, up to 16 MiB and five seconds.
The incoming reader keeps its own pipe end nonblocking. UTF-8 is validated at
EOF. An interrupted or oversized read produces no partial edit.

## Verification

Run from the repository root with the DerpL compiler built. The live test uses
a private headless Sway seat, Xwayland, libxcb, a private D-Bus session, AT-SPI2,
PyGObject, Pillow, grim, wayland-scanner and a C test input device built with libwayland-client and
libxkbcommon. Install Noto Color Emoji for the color and joined-glyph tests.
The XCB fixture connects through a private socket to exercise window creation,
geometry, focus and selection transfers. The retained Vulkan fixture checks
application metadata and frame completion across two fullscreen changes.
Supply a DerpEcosystem session executable for the additional
isolated compositor check. Pass a second path to save the compositor's PPM
capture of the committed IME character. The test does not restart the user's
desktop. On Lavapipe, [icd.py](../../tests/rune/icd.py) preloads the driver
in sanitized clients to keep LLVM caches reachable during leak checking.
There are no leak suppressions. Each isolated Vulkan test selects and keeps
the local ICD mapped before creating a device or starting rendering threads.
When the suite runs inside another project, it finds the SDK's Lavapipe
installation relative to `DERP_STD_DIR`. Explicit `VK_DRIVER_FILES` and
`VK_ICD_FILENAMES` selections take precedence. The private Wayland unit test
requires an explicit test seat. The live
harness exercises the window, IME, clipboard, drag, tabs, mute, slider,
output selection and accessible Unicode edits separately. It checks color pixels,
moves over a joined family emoji and deletes the whole grapheme with one key. It checks thumb
and track pixels during output scale changes from 1 to 1.25, 1.5, 2 and back
to 1 on an existing Sway surface. The private virtual keyboard is destroyed
during key repeat and reconnected. Pointer and keyboard capabilities return
on the same seat. Full removal of the seat global and older Wayland versions
without release requests were not exercised. A window binds one seat.
Set `RUNE_REQUIRE_VULKAN=1` to require Vulkan for every live client,
including the isolated compositor run. This makes an unavailable swapchain
a test failure.

```sh
bin/derp test libs/unicode/derp.toml --sanitize
env -u WAYLAND_DISPLAY -u DISPLAY DBUS_SESSION_BUS_ADDRESS=disabled: \
  LD_LIBRARY_PATH="$PWD/target/lavapipe/usr/lib${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}" \
  bin/derp test libs/rune/derp.toml --sanitize
python libs/rune/pack_assets.py --check
# Force automatic fallback to SHM even on machines with Vulkan.
VK_DRIVER_FILES=/dev/null python tests/rune/check.py ../DerpEcosystem-DerpL/build/derpecosystem-session
# Optional. Requires local Git history, the Rune checkout and Cargo's offline cache.
RUNE_REQUIRE_VULKAN=1 RUNE_UPSTREAM=target/rune-src RUNE_COMPARISON_DIR=target/rune-comparison \
  python tests/rune/check.py ../DerpEcosystem-DerpL/build/derpecosystem-session
python tests/rune/bench.py --base 744cce0 --cpu 2
python tests/rune/bench.py --base 744cce0 --readback
ASAN_OPTIONS=quarantine_size_mb=16:thread_local_quarantine_size_kb=64 \
  python tests/rune/bench.py --stress
```

[bench.py](../../tests/rune/bench.py) builds the same release fixture against the
selected local Git revision and the working tree. It animates the active item
in a 1920×36 panel, a 360×484 menu and a 1280×42 tab strip at scale 1.
The strip uses twelve fixed 100×28 styled buttons so changes to the kit's
tab theme cannot change the render workload between revisions. A separate
Vulkan pass varies the menu size on every frame. A growth pass appends one
log line per frame in a 640×1024 window. Each pass warms up 12 frames
and measures 60. The script compares cumulative Pixman pixel checksums on every
measured frame, including full versus retained output. Build, layout and paint
are timed separately from rasterization
or Vulkan submission through its fence. The compositor callback wait and
Pixman checksum are outside the timed interval. These are isolated Rune scenes.
They do not measure shell IPC, browser startup or end-to-end input latency.

The separate stress run builds with sanitizers, waits for 600 resize frames,
then creates a second window and cycles through 1–72 log lines for 600 frames.
The growth run also inserts 1280- and 2200-pixel-wide strips to force atlas
replacement on a live swapchain. It verifies successful presentation and shutdown. Its timings and memory
usage include sanitizer overhead and are excluded from release measurements.

### Measurements

On the i7-13700K, DerpL 0.26.0, Linux 7.3.6-17-omarchy, RTX 4090 driver
620.85.02, one paired run with Pixman pinned to CPU 2 gave the times below in
microseconds. Each retained row measures updating the previous ARGB frame.
All 180 cumulative CPU checksums matched the original and the new full renderer.
Lavapipe 26.3.1 rows are from a separate software run on the same machine.

| Renderer | Workload | 744cce0 median | Port median | 744cce0 p95 | Port p95 |
| --- | --- | ---: | ---: | ---: | ---: |
| Pixman full | Panel | 526.4 | 244.2 | 535.3 | 257.3 |
| Pixman full | Menu | 1721.9 | 650.6 | 1752.3 | 676.2 |
| Pixman full | Tabs | 521.0 | 217.3 | 523.6 | 221.2 |
| Pixman retained | Panel | — | 38.5 | — | 40.3 |
| Pixman retained | Menu | — | 93.5 | — | 96.9 |
| Pixman retained | Tabs | — | 29.3 | — | 31.4 |
| NVIDIA Vulkan | Panel | 548.6 | 208.9 | 655.4 | 317.5 |
| NVIDIA Vulkan | Menu | 480.3 | 157.2 | 670.8 | 244.3 |
| NVIDIA Vulkan | Tabs | 530.7 | 157.1 | 723.9 | 240.5 |
| Lavapipe | Panel | 841.2 | 608.0 | 1072.5 | 776.9 |
| Lavapipe | Menu | 1065.3 | 745.6 | 1452.6 | 943.7 |
| Lavapipe | Tabs | 952.5 | 672.1 | 1393.2 | 789.0 |
| Lavapipe | Resize | 15369.5 | 888.7 | 17027.4 | 1258.9 |
| Lavapipe | Growth | 2308.8 | 1612.2 | 18402.5 | 2804.6 |

The table isolates rendering. On CPU the separate medians for scene
construction, layout and painting rose from 7.5 to 9.7 µs on the panel,
14.8 to 18.4 µs on the menu and 14.1 to 16.2 µs on the strip. This fixture
uses direct scene construction and has no animated controls.

Pixman skips coverage work for opaque integral spans. Vulkan uploads only
the occupied atlas rows. It retains the device, pipeline and atlas during
resize and caches framebuffers and presentation semaphores per swapchain
image. A larger scene grows the mapped buffer independently. Repeated glyphs
reuse atlas coordinates within a frame. Vulkan tail latency varied substantially.
In an earlier sample before glyph reuse with four Lavapipe workers the menu p95 rose from 1691 to 2402 µs and the tab
strip p95 from 1339 to 1644 µs. One frame is in flight at a time. The single
atlas starts at 1024×256 and grows as needed up to 4096×4096. The actual
packing limit depends on shelf fragmentation. Oversized scenes can use
automatic Pixman fallback. Long-running shell workloads remain unmeasured.

### Missing glyphs

A separate cold-process test uses the multiline search example with
`("\u0378\u0379\u0380\u0381" * 128)` as the paste value, or `"abcd" * 128` as
a control. For DerpL build the release client from `tests/fixtures/rune` and
pass `--text /tmp/field.png "$value"`. For Anomaly use the same event script
and `rows` binary as [compare_text](../../tests/rune/upstream.py), with
`--at 0.25`. Time the whole process including PNG export. Three runs per
case on the machine above gave these medians in milliseconds.

| Implementation | Latin | Missing |
| --- | ---: | ---: |
| DerpL before caching system coverage | 53.4 | 555.1 |
| DerpL with cached coverage | 50.1 | 57.0 |
| Anomaly f80b698 rows | 369.6 | 399.9 |

Both DerpL builds produced byte-identical PNGs and preserved all 512
characters in the accessible value. Compare the increase within each row.
Anomaly uses a development build and initializes wgpu on Lavapipe. The port
uses release mode and Pixman. Neither timing measures a warm keystroke.

### Offscreen output

`--readback` compares each RGBA result with the same scene rendered on the CPU
outside the timer. The measured interval includes synchronous Vulkan readback,
copy and unpremultiplication. The earlier implementation recreated the device
per frame. The persistent renderer also prefers host-cached coherent memory.
An intermediate RTX 4090 build without that memory preference measured
15.7 ms per panel readback. The one-device-per-frame hardware run aborted
during the panel pass. There is no complete hardware baseline for this path.

| Workload | Lavapipe 744cce0 median µs | Lavapipe port median µs | RTX 4090 port median µs | Worst frame mean absolute RGBA error, port |
| --- | ---: | ---: | ---: | ---: |
| Panel | 14895.5 | 335.6 | 193.5 | 0.000535 |
| Menu | 15780.0 | 787.0 | 441.1 | 0.000453 |
| Tabs | 14983.7 | 350.5 | 163.9 | 0.001478 |

The Lavapipe baseline reached an error of 59 channel levels on the panel
and 50 on the other scenes. The port peaked at one level out of 255 across 180
measured frames per driver. The regression test limits each individual
channel to two levels and each frame's mean to 0.10. On the isolated
DerpEcosystem compositor, the 600×360 client with the committed IME character
differed by at most one level per RGB channel between SHM and Lavapipe.
The previous GPU blend produced RGB (85, 85, 85) on the Close button.
Both paths now give (38, 39, 40).

### Hardware run

The private Sway compositor needs DMA-BUF support for this NVIDIA ICD. Use
the render node and ICD paths for the test machine. These settings are local
to the subshell. The session bus for live controls is created by the harness.

```sh
(
  export VK_DRIVER_FILES=/usr/share/vulkan/icd.d/nvidia_icd.json
  export WLR_RENDERER=gles2 WLR_RENDER_DRM_DEVICE=/dev/dri/renderD128
  export __EGL_VENDOR_LIBRARY_FILENAMES=/usr/share/glvnd/egl_vendor.d/10_nvidia.json
  export DBUS_SYSTEM_BUS_ADDRESS=disabled:
  RUNE_REQUIRE_VULKAN=1 tests/rune/with-lsan.sh bin/derp test libs/rune --sanitize
  python tests/rune/bench.py --base 744cce0 --cpu 2 --scenes-only
  python tests/rune/bench.py --readback
  python tests/rune/bench.py --stress
)
```

The baseline aborted on NVIDIA resize. The three fixed-size workloads were
compared independently. The port completed resize and growth, including the
1,200-frame sanitized run with no LSan suppression in the environment above.
Headless wlroots reported a missing backend DRM FD, but the client presented
DMA-BUF frames and received frame callbacks. This does not test physical scanout.

Driver teardown affects leak reports. With automatic EGL vendor selection
and the system bus visible, four offscreen readbacks reported 9,968 bytes in
84 allocations. A standalone C program with four Vulkan instance and device
creation/destruction cycles and no Rune code produced the same totals.
Restricting EGL and D-Bus removed the stress-run report. The short NVIDIA
IME client still reported 732 bytes in 16 allocations at exit. A standalone
reproducer and loader address mappings implicated NVIDIA glcore, glsi,
glvkspirv and gpucomp modules. Run sanitized Vulkan clients through
`tests/rune/with-lsan.sh COMMAND [ARG ...]`. This keeps ICDs loaded long
enough for LeakSanitizer to identify stack frames. The shared
`tests/rune/nvidia.lsan` file excludes only NVIDIA glcore and glsi stacks.
Other leaks remain fatal. The Python fixture harness uses the same exclusions
for hardware clients. Run the command directly for unsuppressed diagnostics.

For the two Vulkan instance lifetimes in the sanitized unit suite, the RTX 4090
run passed all 55 tests and then failed LSan at exit with
1,464 bytes in 32 allocations. [vulkan_lifetime.c](../../tests/rune/vulkan_lifetime.c)
reproduced the same totals without Rune, window creation or drawing. Run it
inside the hardware subshell above with one ICD and one device visible.
The match points to driver teardown and cannot exclude unrelated application
leaks. The Lavapipe suite passed without a leak report.

```sh
clang -Wall -Wextra -Werror -fsanitize=address,undefined -O1 -g \
  tests/rune/vulkan_lifetime.c -lvulkan -o target/rune-vk-lifetime
env -u WAYLAND_DISPLAY -u DISPLAY DBUS_SESSION_BUS_ADDRESS=disabled: \
  target/rune-vk-lifetime
```

Use `Frame.named_begin` for a labelled group without a tab stop.
`Frame.disabled_button_begin` retains a button's accessible name and
layout while excluding it from pointer and keyboard activation.
Close each with `Frame.end`.

Set `tracking` on `UiStyle` or `TextStyle` for additional logical pixels per text cluster. The default is zero.

Set `tabular_nums` on `UiStyle` or `TextStyle` for constant digit advances
with fonts that provide the OpenType `tnum` feature.

`Frame.image_sequence(images, period_ms, style)` loops a retained sequence of
at least two image handles with identical width, height and stride. The period
covers one cycle and must be positive. Visible sequences follow the surface
clock, damage their clipped bounds on frame changes and share the original
pixel buffers. Reduced motion keeps the first frame. Hidden and offscreen
sequences do not request animation frames.

`Frame.bounds(target)` reads the last committed layout in window coordinates.
The rectangle includes the scroll displacement and is not clipped. A missing
or hidden target returns `None`.

Text shaping follows Unicode Emoji_Presentation by default. Explicit VS15 and VS16 selectors request text and emoji presentation respectively. Color depends on the system fonts.

### Vulkan device selection and triangles

Use `Offscreen.hardware_only()` for readback, or call
`Window.require_vulkan_hardware()` before presenting with `BackendKind.Vulkan`.
Device selection accepts integrated, discrete and virtual GPUs. CPU and unknown
devices are skipped, including when a shared device is already warm. Selection
is lazy. Submission fails when no eligible device is available. The default
constructors continue to accept software Vulkan for tests.

`DrawCmd.triangle(a, b, c, color)` fills a triangle in logical coordinates
with the current clip, in painter order. Vulkan rasterizes either winding.
An optional `gradient` uses the same coordinate system as a rectangle's
gradient and spans adjacent triangles without restarting at their edges.
Pixman returns `PaintError.Invalid` for this Vulkan-only primitive.

For a repeating Vulkan image, set `DrawCmd.image_tile` to `Some(Size{...})`
with positive logical dimensions. The pattern starts at the command rectangle's
origin and repeats within that rectangle in one instance. Sampling uses nearest
texels within the source UV region, including for dedicated textures. Pixman
rejects tiled commands. Ordinary images retain their existing filtering.
