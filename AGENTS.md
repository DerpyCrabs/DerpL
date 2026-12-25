# DerpL

## Language and Standard Library Evolution

- At the current stage of development, backward compatibility is not a goal. Change the language and APIs directly without transition periods.
- Migrate all accessible consumers in the same change, including the compiler itself, tools, generators, tests, examples, and project ports. Verify affected usage paths.
- Remove obsolete implementations, aliases, re-exports, and wrappers kept only for older code. Removing a construct must not silently change program meaning.
- Require independent justification for every mechanism. Avoid multiple ways to express the same contract. Preserve ownership guarantees and error handling when simplifying.
- Update the specification, documentation, and tests alongside the implementation. Document only the active model. Negative tests must verify current constraints.

## Agent Discovery & Verification Workflow

- Before guessing stdlib/SDK types, fields, methods, or error codes, query `bin/derp guide api <query>`, `bin/derp guide <topic|DLxxxx>`, or `bin/derp inspect --public` instead of grepping raw `std/` and `libs/` sources.
- Prefer `std.core.refined`, `@derive(Schema)`, `@derive(Config)`, `std.linux.secret.SecretBuf`, and `@explicit_init` over raw primitives, hand-rolled JSON/TOML parsers, or `trust(RawPtr)` wrappers.

