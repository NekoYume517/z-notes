import { commands } from '../../ipc/bindings';
import type { CollabIdentityDto } from '../../ipc/bindings';
import { syncApi, type SyncApi } from './syncApi';

/** One serialized account lifecycle, shared by sync and collaboration. */
export class AccountSync {
  private identity: CollabIdentityDto | null = null;
  private epoch = 0;
  private pending: Promise<void> = Promise.resolve();
  private owned = false;
  private signedOut = false;

  signedIn(): Promise<void> {
    this.signedOut = false;
    return this.refresh();
  }

  constructor(
    private readonly changed: (identity: CollabIdentityDto | null, error: string | null) => void,
    private readonly api: Pick<SyncApi, 'connect' | 'disconnect'> = syncApi,
    private readonly resolve = async (): Promise<CollabIdentityDto | null> => {
      const result = await commands.collabIdentity();
      if (result.status === 'error') throw new Error(result.error.message);
      return result.data;
    },
  ) {}

  refresh(): Promise<void> {
    if (this.signedOut) return Promise.resolve();
    const epoch = this.epoch;
    return this.enqueue(async () => {
      if (epoch !== this.epoch) return;
      try {
        const next = await this.resolve();
        if (epoch !== this.epoch) return;
        if (!next) {
          this.identity = null;
          this.changed(null, null);
          if (this.owned) await this.api.disconnect();
          this.owned = false;
          return;
        }
        const previous = this.identity;
        this.identity = next;
        this.changed(next, null);
        if (!this.owned || previous?.token !== next.token || previous.server_url !== next.server_url) {
          this.owned = true;
          await this.api.connect(next.server_url, next.token);
          if (epoch !== this.epoch) await this.api.disconnect();
        }
      } catch (error) {
        if (epoch !== this.epoch) return;
        const message = error instanceof Error ? error.message : String(error);
        if (message === '登录已失效，请重新登录') {
          this.signedOut = true;
          this.epoch += 1;
          this.identity = null;
          this.changed(null, message);
          await this.api.disconnect();
          this.owned = false;
          return;
        }
        // Transport failures keep the account. The next check retries connecting.
        this.owned = false;
        this.changed(this.identity, message);
      }
    });
  }

  signOut(): Promise<void> {
    this.signedOut = true;
    this.epoch += 1;
    this.identity = null;
    this.changed(null, null);
    this.owned = false;
    // Do not wait for a slow identity refresh before stopping live sockets.
    return this.api.disconnect().then(() => {});
  }

  private enqueue(action: () => Promise<void>): Promise<void> {
    const result = this.pending.then(action);
    this.pending = result.catch(() => {});
    return result;
  }
}
