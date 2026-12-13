# DerpL for VS Code

Rich syntax highlighting, document formatting (`derp fmt`), and live Language Server Protocol support (`derp lsp`) for **DerpL** (`.derp`), backed directly by the 0%-Rust Stage 2 compiler `derp`.

## Features

- **Full Syntax Highlighting** (`syntaxes/derp.tmLanguage.json`):
  - Ownership & linear keywords (`inout`, `own`, `move`, `linear`, `defer`, `errdefer`, `try`)
  - Capability annotations (`can(...)`, `trust(...)`, `Alloc`, `Block`, `Mmio`, `RawPtr`, `Asm`, `Ffi`, `Panic`, `IrqUnsafe`, `Transmute`)
  - Attributes (`@repr(C)`, `@export("C")`, `@extern("C")`, `@test`, `@irq_handler`, `@packed`, `@align(...)`, `@section(...)`)
  - Primitive types, `Slice`/`MutSlice`/`Option`/`Result`/`Atomic*`, builtins/intrinsics, wrapping arithmetic (`+%`, `-%`, `*%`), doc comments (`///`), and nested block comments.
- **Formatting (`Shift+Alt+F` / Format on Save)**: uses `derp fmt` directly.
- **Live LSP (`derp lsp`)**:
  - Real-time diagnostics (`DLxxxx`) on open/type/save
  - Hover signatures (`textDocument/hover`)
  - Go to Definition (`F12` / Ctrl+Click, `textDocument/definition`)
  - Status bar indicator & one-click restart
- **Commands**:
  - `DerpL: Format Document`
  - `DerpL: Restart Language Server`
  - `DerpL: Run derp check on Active File`
  - `DerpL: Run derp test --sanitize on Active File`

## Settings

- `derplang.derpPath` (default: `derp`)
- `derplang.stdPath` (default: empty, use compiler discovery)
- `derplang.enableLsp` (default: `true`)
- `derplang.traceLsp` (default: `false`)
