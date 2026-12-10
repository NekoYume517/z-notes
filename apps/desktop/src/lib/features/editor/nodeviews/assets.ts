/**
 * Shared asset resolution for editor node views (N45).
 *
 * Node attributes keep the vault-relative `href`/`src` the document stores.
 * Only the rendered DOM gets an `asset:` URL, built by the resolver the editor
 * supplies (see `createAssetResolver` in `../attachment`). Keeping the
 * conversion outside the node views means tests can assert exact URLs without
 * a Tauri host, and an unsafe href degrades to a missing card instead of a
 * request outside the vault.
 */

/** Maps a stored (relative, or already displayable) reference to a loadable URL. */
export type AssetUrlResolver = (href: string | null | undefined) => string | null;

/** Options every asset-aware node view accepts. */
export interface NodeViewAssetOptions {
  /** Resolver supplied by the editor; defaults to passing the href through. */
  resolveAsset?: AssetUrlResolver;
}

/** Resolve a reference without converting it (used by tests and web previews). */
export const passthroughAssetResolver: AssetUrlResolver = (href) => {
  const raw = (href ?? '').trim();
  return raw.length > 0 ? raw : null;
};

/** Resolve a reference, tolerating a throwing resolver. */
export function resolveAssetSrc(
  resolve: AssetUrlResolver | undefined,
  href: string | null | undefined,
): string | null {
  const resolver = resolve ?? passthroughAssetResolver;
  try {
    return resolver(href);
  } catch {
    return null;
  }
}
