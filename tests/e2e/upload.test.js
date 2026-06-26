import fs from 'fs';
import os from 'os';
import path from 'path';
import { createClient } from '../helpers/client.js';
import { getSharedEnv } from './sharedEnv.js';

describe('File Upload', () => {
  let serverUrl;
  let testSiteUrl;
  let tmpDir;

  beforeAll(() => {
    const env = getSharedEnv();
    serverUrl = env.serverUrl;
    testSiteUrl = env.testSiteUrl;
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'camofox-upload-'));
  });

  afterAll(() => {
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {}
  });

  function makeFile(name, contents = 'hello') {
    const p = path.join(tmpDir, name);
    fs.writeFileSync(p, contents);
    return p;
  }

  test('uploads a single file to a plain file input via selector', async () => {
    const client = createClient(serverUrl);
    try {
      const tab = await client.createTab(`${testSiteUrl}/upload-page`);
      const file = makeFile('single.txt');

      const result = await client.upload(tab.tabId, {
        selector: '#file-input',
        paths: [file],
      });

      expect(result.ok).toBe(true);
      expect(result.uploaded).toBe(1);
      await client.waitForSnapshotContains(tab.tabId, 'uploaded: single.txt');
    } finally {
      await client.cleanup();
    }
  });

  test('uploads multiple files at once', async () => {
    const client = createClient(serverUrl);
    try {
      const tab = await client.createTab(`${testSiteUrl}/upload-page`);
      const a = makeFile('a.txt');
      const b = makeFile('b.txt');

      const result = await client.upload(tab.tabId, {
        selector: '#file-input',
        paths: [a, b],
      });

      expect(result.ok).toBe(true);
      expect(result.uploaded).toBe(2);
      const snap = await client.waitForSnapshotContains(tab.tabId, 'uploaded:');
      expect(snap.snapshot).toContain('a.txt');
      expect(snap.snapshot).toContain('b.txt');
    } finally {
      await client.cleanup();
    }
  });

  test('falls back to the native file chooser for a button trigger', async () => {
    const client = createClient(serverUrl);
    try {
      const tab = await client.createTab(`${testSiteUrl}/upload-page`);
      const file = makeFile('viaDialog.txt');

      // #trigger is a <button>, not an <input type=file>; setInputFiles must
      // fail and the endpoint must fall back to the file-chooser path.
      const result = await client.upload(tab.tabId, {
        selector: '#trigger',
        paths: [file],
      });

      expect(result.ok).toBe(true);
      await client.waitForSnapshotContains(tab.tabId, 'uploaded: viaDialog.txt');
    } finally {
      await client.cleanup();
    }
  });

  // Input validation runs before any session/tab lookup, so these cases need no
  // real browser tab -- a dummy tabId keeps them fast and immune to launch flakiness.
  test('rejects when the file does not exist', async () => {
    const client = createClient(serverUrl);
    await expect(
      client.upload('no-such-tab', {
        selector: '#file-input',
        paths: [path.join(tmpDir, 'does-not-exist.txt')],
      })
    ).rejects.toMatchObject({ status: 400 });
  });

  test('rejects when neither ref nor selector is provided', async () => {
    const client = createClient(serverUrl);
    const file = makeFile('orphan.txt');
    await expect(
      client.upload('no-such-tab', { paths: [file] })
    ).rejects.toMatchObject({ status: 400 });
  });
});
