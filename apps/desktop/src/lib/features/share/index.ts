/**
 * Share feature public surface (N38).
 *
 * Pure model + server API + Svelte entry points. Import from here from the
 * shell or the command palette; tests live next to each module.
 */

export {
  SHARE_PERMISSIONS,
  SHARE_TTL_OPTIONS,
  buildShareLink,
  buildSnapshotLink,
  docIdForNote,
  formatCreatedAt,
  formatExpiry,
  maskToken,
  normalizeServerBase,
  permissionHint,
  permissionLabel,
  shareStatus,
  statusLabel,
  tokenFromShareLink,
  validateAdminToken,
  type IssuedShare,
  type SharePermission,
  type ShareStatus,
  type ShareSummary,
  type TtlOption,
} from './shareModel';

export {
  ShareApiError,
  createShareApi,
  describeShareError,
  parseIssued,
  parseSummary,
  type CreateShareInput,
  type FetchLike,
  type ShareApi,
  type ShareUpdate,
} from './shareApi';

export { createShareCommand } from './shareCommand';
export { default as ShareButton } from './ShareButton.svelte';
export { default as SharePanel } from './SharePanel.svelte';