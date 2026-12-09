# DerpLang for VS Code

Rich syntax highlighting, document formatting (`derpc fmt`), and live Language Server Protocol support (`derpc lsp`) for **DerpLang** (`.derp`), backed directly by the 0%-Rust Stage 2 compiler `/home/crab/Projects/DerpLang/bin/derpc`.

## Features

- **Full Syntax Highlighting** (`syntaxes/derp.tmLanguage.json`):
  - Ownership & linear keywords (`inout`, `own`, `move`, `linear`, `defer`, `errdefer`, `try`)
  - Capability annotations (`can(...)`, `trust(...)`, `Alloc`, `Block`, `Mmio`, `RawPtr`, `Asm`, `Ffi`, `Panic`, `IrqUnsafe`, `Transmute`)
  - Attributes (`@repr(C)`, `@export("C")`, `@extern("C")`, `@test`, `@irq_handler`, `@packed`, `@align(...)`, `@section(...)`)
  - Primitive types, `Slice`/`MutSlice`/`Option`/`Result`/`Atomic*`, builtins/intrinsics, wrapping arithmetic (`+%`, `-%`, `*%`), doc comments (`///`), and nested block comments.
- **Formatting (`Shift+Alt+F` / Format on Save)**: uses `derpc fmt` directly.
- **Live LSP (`derpc lsp`)**:
  - Real-time diagnostics (`DLxxxx`) on open/type/save
  - Hover signatures (`textDocument/hover`)
  - Go to Definition (`F12` / Ctrl+Click, `textDocument/definition`)
  - Status bar indicator & one-click restart
- **Commands**:
  - `DerpLang: Format Document`
  - `DerpLang: Restart Language Server`
  - `DerpLang: Run derpc check on Active File`
  - `DerpLang: Run derpc test --sanitize on Active File`

## Settings

- `derplang.derpcPath` (default: `/home/crab/Projects/DerpLang/bin/derpc`)
- `derplang.stdPath` (default: `/home/crab/Projects/DerpLang/std`)
- `derplang.enableLsp` (default: `true`)
- `derplang.traceLsp` (default: `false`)
