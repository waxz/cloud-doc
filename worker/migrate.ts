import schema from '../migrations/0001_schema.sql';
import adminStorage from '../migrations/0002_admin_storage.sql';
import workspaceStorageBindings from '../migrations/0003_workspace_storage_bindings.sql';
import notifications from '../migrations/0004_notifications.sql';
import messagesTodos from '../migrations/0005_messages_todos.sql';
import todoReferences from '../migrations/0006_todo_references.sql';
import commentVisibility from '../migrations/0007_comment_visibility.sql';
import pdfAnnotations from '../migrations/0008_pdf_annotations.sql';
import commentHighlightColor from '../migrations/0009_comment_highlight_color.sql';
import commentHighlightShape from '../migrations/0010_comment_highlight_shape.sql';
import commentQuoteIndex from '../migrations/0011_comment_quote_index.sql';
import usage from '../migrations/0012_usage.sql';
import indexes from '../migrations/0013_indexes.sql';
import workspaceFiles from '../migrations/0014_workspace_files_shared_storage.sql';
import linkWorkspaceStorage from '../migrations/0015_link_workspace_storage.sql';
import commentParent from '../migrations/0016_comment_parent.sql';
import storageRootPath from '../migrations/0017_storage_root_path.sql';
import appSettings from '../migrations/0018_app_settings.sql';
import workspaceLimits from '../migrations/0019_workspace_limits.sql';
import projectReadOnly from '../migrations/0020_project_read_only.sql';
import workspaceCommentLimit from '../migrations/0021_workspace_comment_limit.sql';
import mcpTokens from '../migrations/0022_mcp_tokens.sql';
import storageFootprint from '../migrations/0023_storage_footprint.sql';
import graphIndex from '../migrations/0024_graph_index.sql';
import r2Storage from '../migrations/0025_r2_storage.sql';
import doD1Efficiency from '../migrations/0026_do_d1_efficiency.sql';
import userAvatar from '../migrations/0027_user_avatar.sql';
import passwordRecoveryLinks from '../migrations/0028_password_recovery_links.sql';
import auditIndexes from '../migrations/0029_audit_indexes.sql';
import scopeSharesAndStyle from '../migrations/0030_scope_shares_and_workspace_style.sql';
import documentSharePermission from '../migrations/0031_document_share_permission.sql';
import pdfFingerprint from '../migrations/0032_pdf_fingerprint.sql';
import pageLinks from '../migrations/0033_page_links.sql';
import webClips from '../migrations/0034_web_clips.sql';
import selfSignup from '../migrations/0035_self_signup.sql';
import storageTrash from '../migrations/0036_storage_trash.sql';
import errorLog from '../migrations/0037_error_log.sql';
import trash from '../migrations/0038_trash.sql';
import sansDefault from '../migrations/0039_sans_default.sql';

/**
 * Migrations bundled into the Worker, applied on first use so a plain
 * `wrangler deploy` is enough. Add new files here as well as in migrations/.
 * Uses Wrangler's `d1_migrations` table, so `wrangler d1 migrations apply`
 * still works and sees the same state.
 */
const MIGRATIONS: [name: string, sql: string][] = [
  ['0001_schema.sql', schema],
  ['0002_admin_storage.sql', adminStorage],
  ['0003_workspace_storage_bindings.sql', workspaceStorageBindings],
  ['0004_notifications.sql', notifications],
  ['0005_messages_todos.sql', messagesTodos],
  ['0006_todo_references.sql', todoReferences],
  ['0007_comment_visibility.sql', commentVisibility],
  ['0008_pdf_annotations.sql', pdfAnnotations],
  ['0009_comment_highlight_color.sql', commentHighlightColor],
  ['0010_comment_highlight_shape.sql', commentHighlightShape],
  ['0011_comment_quote_index.sql', commentQuoteIndex],
  ['0012_usage.sql', usage],
  ['0013_indexes.sql', indexes],
  ['0014_workspace_files_shared_storage.sql', workspaceFiles],
  ['0015_link_workspace_storage.sql', linkWorkspaceStorage],
  ['0016_comment_parent.sql', commentParent],
  ['0017_storage_root_path.sql', storageRootPath],
  ['0018_app_settings.sql', appSettings],
  ['0019_workspace_limits.sql', workspaceLimits],
  ['0020_project_read_only.sql', projectReadOnly],
  ['0021_workspace_comment_limit.sql', workspaceCommentLimit],
  ['0022_mcp_tokens.sql', mcpTokens],
  ['0023_storage_footprint.sql', storageFootprint],
  ['0024_graph_index.sql', graphIndex],
  ['0025_r2_storage.sql', r2Storage],
  ['0026_do_d1_efficiency.sql', doD1Efficiency],
  ['0027_user_avatar.sql', userAvatar],
  ['0028_password_recovery_links.sql', passwordRecoveryLinks],
  ['0029_audit_indexes.sql', auditIndexes],
  ['0030_scope_shares_and_workspace_style.sql', scopeSharesAndStyle],
  ['0031_document_share_permission.sql', documentSharePermission],
  ['0032_pdf_fingerprint.sql', pdfFingerprint],
  ['0033_page_links.sql', pageLinks],
  ['0034_web_clips.sql', webClips],
  ['0035_self_signup.sql', selfSignup],
  ['0036_storage_trash.sql', storageTrash],
  ['0037_error_log.sql', errorLog],
  ['0038_trash.sql', trash],
  ['0039_sans_default.sql', sansDefault],
];

/** Splits a migration into statements (no semicolons inside strings in these files). */
function statements(sql: string): string[] {
  return sql
    .split('\n')
    .filter((line) => !line.trim().startsWith('--'))
    .join('\n')
    .split(/;\s*(?:\n|$)/)
    .map((s) => s.trim())
    .filter(Boolean);
}

async function migrate(db: D1Database): Promise<void> {
  await db
    .prepare(
      `CREATE TABLE IF NOT EXISTS d1_migrations (
         id INTEGER PRIMARY KEY AUTOINCREMENT,
         name TEXT UNIQUE,
         applied_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL)`
    )
    .run();
  const { results } = await db.prepare('SELECT name FROM d1_migrations').all<{ name: string }>();
  const applied = new Set(results.map((r) => r.name));
  for (const [name, sql] of MIGRATIONS) {
    if (applied.has(name)) continue;
    try {
      // One batch is one transaction: the bookkeeping row and the schema land together.
      await db.batch([db.prepare('INSERT INTO d1_migrations (name) VALUES (?)').bind(name), ...statements(sql).map((s) => db.prepare(s))]);
    } catch (err) {
      // Another isolate may have applied it first (the INSERT hits the UNIQUE name).
      if (!(await db.prepare('SELECT 1 FROM d1_migrations WHERE name = ?').bind(name).first())) throw err;
    }
  }
}

let current = false;

/**
 * Resolves once the schema is current; once it has been seen to be, this isolate doesn't ask again. Only that outcome is
 * kept, never the check while it runs: a request that ends first takes its pending work with it, and every later request
 * waiting on that would fail. Requests that arrive together each check, which `migrate` allows for.
 */
export async function ensureSchema(db: D1Database): Promise<void> {
  if (current) return;
  await migrate(db);
  current = true;
}
