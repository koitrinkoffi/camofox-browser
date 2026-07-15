import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';

function getUserPersistencePaths(profileDir, userId) {
  const rootDir = path.resolve(profileDir);
  const safeUserDir = crypto
    .createHash('sha256')
    .update(String(userId))
    .digest('hex')
    .slice(0, 32);

  const userDir = path.join(rootDir, safeUserDir);
  return {
    rootDir,
    userDir,
    storageStatePath: path.join(userDir, 'storage-state.json'),
    metaPath: path.join(userDir, 'meta.json'),
  };
}

async function loadPersistedStorageState(profileDir, userId, logger = console) {
  if (!profileDir) return undefined;

  const { storageStatePath } = getUserPersistencePaths(profileDir, userId);

  try {
    const raw = await fs.readFile(storageStatePath, 'utf8');
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return undefined;
    if (!Array.isArray(parsed.cookies)) return undefined;
    if (parsed.origins !== undefined && !Array.isArray(parsed.origins)) return undefined;
    return storageStatePath;
  } catch (err) {
    if (err?.code === 'ENOENT') return undefined;
    logger?.warn?.('failed to load persisted storage state', {
      userId: String(userId),
      storageStatePath,
      error: err?.message || String(err),
    });
    return undefined;
  }
}

// Cookies whose presence marks an authenticated session. A persist must never
// DOWNGRADE the on-disk state from "has this cookie" to "lost it": when a site
// (e.g. LinkedIn's anti-automation) transiently logs the live context out and
// redirects to /login, the periodic flush would otherwise overwrite a perfectly
// good saved login with the logged-out state, permanently destroying the
// session. Guarding these names makes the flush strictly non-destructive: it can
// only ever ADD/refresh auth cookies on disk, never remove them.
// Override/extend via CAMOFOX_PROTECTED_COOKIES (comma-separated).
const PROTECTED_COOKIES = (process.env.CAMOFOX_PROTECTED_COOKIES || 'li_at')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);

function hasLiveCookie(state, name) {
  const now = Date.now() / 1000;
  return (
    !!state &&
    Array.isArray(state.cookies) &&
    state.cookies.some(
      (c) =>
        c &&
        c.name === name &&
        c.value &&
        (c.expires === -1 || c.expires === undefined || c.expires === null || c.expires > now)
    )
  );
}

async function readStorageStateFile(p) {
  try {
    return JSON.parse(await fs.readFile(p, 'utf8'));
  } catch {
    return null;
  }
}

async function persistStorageState({ profileDir, userId, context, logger = console }) {
  if (!profileDir || !context) {
    return { persisted: false, reason: 'disabled' };
  }

  const { userDir, storageStatePath, metaPath } = getUserPersistencePaths(profileDir, userId);
  const suffix = `.tmp-${process.pid}-${Date.now()}`;
  const tmpStoragePath = `${storageStatePath}${suffix}`;
  const tmpMetaPath = `${metaPath}${suffix}`;

  try {
    await fs.mkdir(userDir, { recursive: true });
    await context.storageState({ path: tmpStoragePath });

    // Anti-downgrade guard: if the on-disk state currently holds a protected auth
    // cookie that the freshly-captured state has lost, keep the good one on disk.
    if (PROTECTED_COOKIES.length) {
      const [nextState, prevState] = await Promise.all([
        readStorageStateFile(tmpStoragePath),
        readStorageStateFile(storageStatePath),
      ]);
      const downgraded = PROTECTED_COOKIES.find(
        (name) => hasLiveCookie(prevState, name) && !hasLiveCookie(nextState, name)
      );
      if (downgraded) {
        await fs.unlink(tmpStoragePath).catch(() => {});
        logger?.warn?.('skipped auth-downgrading storage persist', {
          userId: String(userId),
          cookie: downgraded,
          storageStatePath,
        });
        return { persisted: false, reason: 'auth_downgrade_skipped', cookie: downgraded };
      }
    }

    await fs.rename(tmpStoragePath, storageStatePath);
    await fs.writeFile(
      tmpMetaPath,
      JSON.stringify(
        {
          userId: String(userId),
          updatedAt: new Date().toISOString(),
          storageStatePath,
        },
        null,
        2
      )
    );
    await fs.rename(tmpMetaPath, metaPath);
    return { persisted: true, userDir, storageStatePath, metaPath };
  } catch (err) {
    await fs.unlink(tmpStoragePath).catch(() => {});
    await fs.unlink(tmpMetaPath).catch(() => {});
    logger?.warn?.('failed to persist storage state', {
      userId: String(userId),
      storageStatePath,
      error: err?.message || String(err),
    });
    return { persisted: false, reason: 'error', error: err };
  }
}

export {
  getUserPersistencePaths,
  loadPersistedStorageState,
  persistStorageState,
};
