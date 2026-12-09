/**
 * Ambient types for simple-mind-map (node N24).
 *
 * The published package points `types` at `./types/index.d.ts`, but that file is
 * not shipped in the npm tarball, so TypeScript sees an untyped module. These
 * declarations give us `any`-safe handles for the library and its deep plugin
 * imports without pulling in (absent) upstream types.
 *
 * The library is only ever loaded lazily from `MindMap.svelte`; nothing here is
 * part of the first-paint bundle.
 */
declare module 'simple-mind-map' {
  const MindMap: any;
  export default MindMap;
}

declare module 'simple-mind-map/*' {
  const plugin: any;
  export default plugin;
}