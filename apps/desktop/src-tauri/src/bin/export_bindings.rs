//! Generates the TypeScript IPC bindings consumed by the frontend.
//!
//! Run through `pnpm gen:bindings`. The output is deterministic, so re-running
//! the command produces byte-identical files (CI can gate on
//! `pnpm gen:bindings && git diff --exit-code`).
//!
//! The output path is anchored to `CARGO_MANIFEST_DIR` rather than the current
//! working directory, so the binary writes to the same place no matter where it
//! is invoked from.

use std::path::PathBuf;

use specta_typescript::Typescript;
use znotes_desktop_lib::bindings;

fn main() -> Result<(), Box<dyn std::error::Error>> {
    // `<repo>/apps/desktop/src-tauri` -> `<repo>/apps/desktop/src/lib/ipc/bindings.ts`
    let out = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("..")
        .join("src")
        .join("lib")
        .join("ipc")
        .join("bindings.ts");

    bindings::builder().export(Typescript::default(), &out)?;

    println!("wrote {}", out.display());
    Ok(())
}
