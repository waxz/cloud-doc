import type { PageRoom } from './page-room.js';
import type { ReadCache } from './read-cache.js';

export interface Env {
  DB: D1Database;
  PageRoom: DurableObjectNamespace<PageRoom>;
  /** Cache in front of D1 (see worker/read-cache.ts); every write to D1 clears it. */
  ReadCache?: DurableObjectNamespace<ReadCache>;
  /** "1" answers the page-opening requests from `ReadCache` while nothing has changed. */
  CACHE_READS?: string;
  /** "1" sends signed-out visitors of a share link ready-made HTML (see share-html.ts). */
  STATIC_SHARES?: string;
  STATIC_PAGES?: string;
  /** Where to create the cache: a Durable Object location hint such as "apac", "weur" or "enam". */
  CACHE_LOCATION?: string;
  ASSETS: Fetcher;
  /** Optional Cloudflare Pages Service Binding to the `cloud-doc` Worker (forwards API/sync/MCP without opening local D1 twice). */
  WORKER?: Fetcher;
  /** Optional Cloudflare R2 bucket binding (`[[r2_buckets]]` in wrangler.toml) for admin storage. */
  R2?: R2Bucket;
  /** PBKDF2 iterations for new password hashes (default 50,000; Workers allow up to 100,000). */
  PASSWORD_ITERATIONS?: string;
  /** Optional secret: when set, storage passwords are encrypted in D1 (see worker/secret.ts). */
  STORAGE_KEY?: string;
  /**
   * Optional secret (16+ characters) that switches on admin recovery mode: whoever knows it can set a new password for
   * an admin account from the sign-in page. Set and change it in the Cloudflare dashboard (Variables and Secrets).
   */
  RECOVERY_SECRET?: string;
}
