import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createAdminApi,
  createSetupApi,
  isForbiddenError,
  normalizeActivity,
  normalizeAdminSettings,
  normalizeAttachments,
  normalizeCleanupResult,
  normalizeInvites,
  normalizeOverview,
  normalizeRegistrationSettings,
  normalizeSystem,
  normalizeUsers,
  type AdminHost,
} from './adminApi';
import { clearSession, saveSession, type FetchLike, type Session } from './auth';

const SESSION: Session = {
  access: 'za1.access',
  refresh: 'zr1.refresh',
  userId: 'user-1',
  email: 'admin@example.com',
  deviceId: 'web-device',
  serverUrl: 'http://127.0.0.1:8787',
  issuedAt: Date.now(),
};

const TOKENS = {
  access_token: 'za1.new',
  refresh_token: 'zr1.new',
  token_type: 'Bearer',
  expires_in: 900,
  user_id: 'user-1',
  device_id: 'web-device',
};

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function fakeHost(fetchImpl: FetchLike): AdminHost & { setSession: ReturnType<typeof vi.fn>; onSessionLost: ReturnType<typeof vi.fn> } {
  return {
    fetchImpl,
    origin: 'http://127.0.0.1:8787',
    getSession: () => SESSION,
    setSession: vi.fn(),
    onSessionLost: vi.fn(),
  };
}

beforeEach(() => {
  clearSession();
});

describe('admin response normalizers', () => {
  it('reads nested and camelCase overview counters with series', () => {
    const raw = {
      totals: {
        total_notes: 42,
        total_users: 5,
        sync_count: 120,
        upload_bytes: 2048,
        download_bytes: 4096,
        todayWords: 350,
      },
      online: { users: 3, devices: 4 },
      attachments: { count: 9, bytes: 8192, dedupeSavedBytes: 1024 },
      ai: { calls: 7, total_tokens: 9000, input_tokens: 3000, output_tokens: 6000 },
      cpuPercent: 12.5,
      process_memory_bytes: 1048576,
      series: [
        {
          label: '10:00',
          upload_bytes: 100,
          download_bytes: 200,
          sync_count: 5,
          words: 10,
          notes: 1,
          cpu_percent: 10,
          memory_bytes: 500,
        },
        {
          label: '11:00',
          uploadBytes: 150,
          downloadBytes: 250,
          syncCount: 7,
          wordsAdded: 20,
          notesCreated: 2,
          cpuPercent: 20,
          memoryBytes: 600,
        },
      ],
    };
    const overview = normalizeOverview(raw, '24h');
    expect(overview.totalNotes).toBe(42);
    expect(overview.totalUsers).toBe(5);
    expect(overview.syncCount).toBe(120);
    expect(overview.uploadBytes).toBe(2048);
    expect(overview.downloadBytes).toBe(4096);
    expect(overview.todayWords).toBe(350);
    expect(overview.onlineUsers).toBe(3);
    expect(overview.onlineDevices).toBe(4);
    expect(overview.attachmentCount).toBe(9);
    expect(overview.attachmentBytes).toBe(8192);
    expect(overview.dedupeSavedBytes).toBe(1024);
    expect(overview.aiCalls).toBe(7);
    expect(overview.aiTokens).toBe(9000);
    expect(overview.aiPromptTokens).toBe(3000);
    expect(overview.aiCompletionTokens).toBe(6000);
    expect(overview.cpuPercent).toBe(12.5);
    expect(overview.processMemoryBytes).toBe(1048576);
    expect(overview.points).toHaveLength(2);
    expect(overview.points[1]).toMatchObject({
      label: '11:00',
      uploadBytes: 150,
      downloadBytes: 250,
      syncCount: 7,
      words: 20,
      notes: 2,
      cpuPercent: 20,
      memoryBytes: 600,
    });
  });

  it('falls back to series sums and zero values when fields are missing', () => {
    const derived = normalizeOverview(
      {
        series: [
          { hour: '2026-12-20T01:00:00Z', upload_bytes: 10, download_bytes: 20, sync_count: 1, words: 5 },
          { hour: '2026-12-20T02:00:00Z', upload_bytes: 15, download_bytes: 25, sync_count: 2, words: 7 },
        ],
      },
      '24h',
    );
    expect(derived.uploadBytes).toBe(25);
    expect(derived.downloadBytes).toBe(45);
    expect(derived.syncCount).toBe(3);
    expect(derived.todayWords).toBe(12);
    expect(derived.totalNotes).toBe(0);
    expect(derived.onlineUsers).toBe(0);
    expect(derived.points[0].label).toMatch(/\d{2}:00/);

    const empty = normalizeOverview(null, '7d');
    expect(empty.points).toEqual([]);
    expect(empty.syncCount).toBe(0);
    expect(empty.aiCalls).toBe(0);
  });

  it('normalizes users, invites, registration and smtp from alternate field names', () => {
    const users = normalizeUsers({
      users: [
        {
          user_id: 'u1',
          email: 'boss@example.com',
          is_admin: true,
          created_at: 1700000000,
          last_seen_at: '2026-12-20T00:00:00Z',
          sessions: [{ id: 1 }, { id: 2 }],
          devices: 3,
          notes: 4,
        },
        {
          id: 'u2',
          email: 'member@example.com',
          role: 'user',
          active: false,
          sessionCount: 1,
          deviceCount: 1,
        },
      ],
    });
    expect(users).toHaveLength(2);
    expect(users[0]).toMatchObject({
      id: 'u1',
      email: 'boss@example.com',
      isAdmin: true,
      role: 'admin',
      disabled: false,
      sessionCount: 2,
      deviceCount: 3,
      noteCount: 4,
    });
    expect(users[0].createdAt).toBe(1700000000000);
    expect(users[1]).toMatchObject({ id: 'u2', role: 'user', disabled: true, sessionCount: 1 });

    const invites = normalizeInvites([
      { invite_code: 'ABCD', used_count: 2, max_uses: 5, expires_at: 1700000000, note: 'team' },
      { code: 'FREE', max_uses: 0, revoked: true },
    ]);
    expect(invites[0]).toMatchObject({ code: 'ABCD', uses: 2, maxUses: 5, note: 'team' });
    expect(invites[0].expiresAt).toBe(1700000000000);
    expect(invites[1]).toMatchObject({ code: 'FREE', maxUses: null, revoked: true });

    const reg = normalizeRegistrationSettings({
      registration_mode: 'email_verification',
      smtp: {
        smtp_host: 'smtp.example.com',
        smtp_port: 465,
        smtp_username: 'mailer',
        password: 'secret',
        from_address: 'Z-Notes <noreply@example.com>',
        starttls: false,
      },
    });
    expect(reg.mode).toBe('email');
    expect(reg.smtp).toEqual({
      host: 'smtp.example.com',
      port: 465,
      username: 'mailer',
      password: 'secret',
      from: 'Z-Notes <noreply@example.com>',
      secure: true,
    });
    expect(normalizeRegistrationSettings({ mode: 'invite_only' }).mode).toBe('invite');
    expect(normalizeRegistrationSettings({ registration_mode: 'anything' }).mode).toBe('open');
  });

  it('normalizes unreferenced attachments with countdown and cleanup result', () => {
    const now = 1_700_000_000_000;
    const report = normalizeAttachments(
      {
        summary: {
          attachment_count: 12,
          total_bytes: 5000,
          blob_count: 8,
          blob_bytes: 3000,
          dedupe_saved_bytes: 2000,
          retention_days: 30,
        },
        unreferenced: [
          {
            name: 'old.png',
            size: 1200,
            user_id: 'u1',
            note_uid: 'n1',
            last_referenced_at: Math.floor(now / 1000) - 3600,
          },
          { id: 'b2', filename: 'gone.bin', bytes: 300, referenced: true },
        ],
      },
      now,
    );
    expect(report.items).toHaveLength(1);
    expect(report.items[0]).toMatchObject({
      filename: 'old.png',
      size: 1200,
      userId: 'u1',
      noteUid: 'n1',
    });
    const expectedRemaining = 30 * 86400 - 3600;
    expect(report.items[0].expiresAt).toBe(now + expectedRemaining * 1000);
    expect(report.items[0].remainingSeconds).toBe(expectedRemaining);
    expect(report.totalCount).toBe(12);
    expect(report.totalBytes).toBe(5000);
    expect(report.dedupeSavedBytes).toBe(2000);
    expect(report.unreferencedCount).toBe(1);
    expect(report.unreferencedBytes).toBe(1200);
    expect(report.retentionDays).toBe(30);

    const cleanup = normalizeCleanupResult({
      removed_attachments: 2,
      removed_blobs: 1,
      freed_bytes: 2048,
    });
    expect(cleanup).toEqual({ removedAttachments: 2, removedBlobs: 1, freedBytes: 2048 });
  });

  it('normalizes system stats and activity events', () => {
    const now = 1_700_000_000_000;
    const system = normalizeSystem(
      {
        cpu: 33,
        memory: { used_bytes: 4 * 1024 ** 3, total_bytes: 8 * 1024 ** 3 },
        process: { rss_bytes: 512 * 1024 * 1024 },
        uptime: 90061,
        db_size_bytes: 4096,
        disk: { free_bytes: 100, total_bytes: 400 },
        version: '1.2.3',
        platform: 'linux',
        cpu_cores: 8,
        active_connections: 5,
        samples: [
          { t: Math.floor(now / 1000) - 2, cpu_percent: 10, memory_bytes: 100, rss_bytes: 50 },
          { t: Math.floor(now / 1000) - 1, cpu_percent: 20, memory_bytes: 200, rss_bytes: 60 },
        ],
      },
      now,
    );
    expect(system).toMatchObject({
      cpuPercent: 33,
      memoryUsedBytes: 4 * 1024 ** 3,
      memoryTotalBytes: 8 * 1024 ** 3,
      processMemoryBytes: 512 * 1024 * 1024,
      uptimeSeconds: 90061,
      dbSizeBytes: 4096,
      diskFreeBytes: 100,
      diskTotalBytes: 400,
      version: '1.2.3',
      os: 'linux',
      cpuCores: 8,
      activeConnections: 5,
    });
    expect(system.points).toHaveLength(2);
    expect(system.points[1]).toMatchObject({ cpuPercent: 20, memoryBytes: 200, processMemoryBytes: 60 });

    const events = normalizeActivity({
      events: [
        {
          id: 'e1',
          action: 'user_disabled',
          actor: { email: 'admin@example.com' },
          target: { email: 'bob@example.com' },
          detail: '停用了账号',
          created_at: 1700000000,
          ip: '127.0.0.1',
          level: 'warning',
        },
      ],
    });
    expect(events[0]).toMatchObject({
      id: 'e1',
      action: 'user_disabled',
      actor: 'admin@example.com',
      target: 'bob@example.com',
      detail: '停用了账号',
      ip: '127.0.0.1',
      level: 'warning',
    });
    expect(events[0].createdAt).toBe(1700000000000);
    expect(normalizeActivity([{ action: 'login' }])).toHaveLength(1);
  });
});

describe('backend-shaped admin responses', () => {
  it('reads the real /api/admin/overview payload', () => {
    const raw = {
      generated_at: 1700000000,
      range: '24h',
      today_words: 12,
      total_words: 340,
      today_notes_updated: 1,
      total_notes: 7,
      total_folders: 2,
      total_users: 3,
      active_users_today: 2,
      online_sessions: 4,
      active_devices: 5,
      total_ai_calls: 9,
      total_ai_tokens: 1200,
      total_ai_prompt_tokens: 400,
      total_ai_completion_tokens: 800,
      attachment_count: 6,
      attachment_blob_count: 4,
      attachment_storage_bytes: 4096,
      attachment_dedupe_savings_bytes: 1024,
      attachment_unreferenced_count: 1,
      attachment_unreferenced_bytes: 512,
      range_totals: {
        upload_bytes: 2048,
        download_bytes: 4096,
        requests: 50,
        errors: 1,
        sync_ops: 17,
        ai_calls: 3,
        ai_tokens: 300,
      },
      series: [
        { bucket: '2026-12-20T10:00Z', upload_bytes: 100, download_bytes: 200, requests: 2, errors: 0, sync_ops: 4, ai_calls: 1, ai_tokens: 50 },
        { bucket: '2026-12-20T11:00Z', upload_bytes: 300, download_bytes: 400, requests: 5, errors: 0, sync_ops: 6, ai_calls: 0, ai_tokens: 0 },
      ],
    };
    const overview = normalizeOverview(raw, '24h');
    expect(overview.todayWords).toBe(12);
    expect(overview.totalWords).toBe(340);
    expect(overview.totalNotes).toBe(7);
    expect(overview.totalUsers).toBe(3);
    expect(overview.onlineUsers).toBe(2);
    expect(overview.onlineDevices).toBe(5);
    expect(overview.uploadBytes).toBe(2048);
    expect(overview.downloadBytes).toBe(4096);
    expect(overview.syncCount).toBe(17);
    expect(overview.aiCalls).toBe(9);
    expect(overview.aiTokens).toBe(1200);
    expect(overview.aiPromptTokens).toBe(400);
    expect(overview.aiCompletionTokens).toBe(800);
    expect(overview.attachmentCount).toBe(6);
    expect(overview.attachmentBytes).toBe(4096);
    expect(overview.dedupeSavedBytes).toBe(1024);
    expect(overview.points).toHaveLength(2);
    expect(overview.points[0]).toMatchObject({ uploadBytes: 100, downloadBytes: 200, syncCount: 4 });
    expect(overview.points[0].label).toMatch(/^\d{2}:00$/);
  });

  it('reads the real /api/admin/system payload (current + platform + samples)', () => {
    const now = 1_700_000_000_000;
    const system = normalizeSystem(
      {
        now: 1700000000,
        uptime_seconds: 3600,
        platform: { os: 'windows', arch: 'x86_64', hostname: 'srv-1', cpu_count: 12 },
        current: {
          sampled_at: 1700000000,
          cpu_percent: 18.5,
          process_cpu_percent: 2.5,
          process_rss_bytes: 104857600,
          system_mem_used_bytes: 2147483648,
          system_mem_total_bytes: 8589934592,
          system_mem_percent: 25,
          db_bytes: 8192,
        },
        series: [
          { sampled_at: 1699999995, cpu_percent: 10, process_cpu_percent: 1, process_rss_bytes: 50, system_mem_used_bytes: 100, system_mem_total_bytes: 400 },
          { sampled_at: 1700000000, cpu_percent: 20, process_cpu_percent: 2, process_rss_bytes: 60, system_mem_used_bytes: 120, system_mem_total_bytes: 400 },
        ],
      },
      now,
    );
    expect(system).toMatchObject({
      cpuPercent: 18.5,
      processMemoryBytes: 104857600,
      memoryUsedBytes: 2147483648,
      memoryTotalBytes: 8589934592,
      uptimeSeconds: 3600,
      dbSizeBytes: 8192,
      os: 'windows',
      hostname: 'srv-1',
      cpuCores: 12,
    });
    expect(system.points).toHaveLength(2);
    expect(system.points[1]).toMatchObject({
      cpuPercent: 20,
      memoryBytes: 120,
      processMemoryBytes: 60,
    });
  });

  it('reads the real /api/admin/attachments payload including orphan blobs and summary', () => {
    const now = 1_700_000_000_000;
    const report = normalizeAttachments(
      {
        now: 1700000000,
        retention_days: 30,
        retention_seconds: 30 * 86400,
        summary: {
          total_attachments: 10,
          referenced_attachments: 9,
          unreferenced_attachments: 1,
          attachment_bytes: 5000,
          unreferenced_bytes: 1200,
          blob_count: 6,
          blob_bytes: 3000,
          orphan_blob_count: 1,
          orphan_blob_bytes: 800,
          dedupe_savings_bytes: 2000,
          retention_days: 30,
        },
        attachments: [
          {
            kind: 'attachment',
            user_id: 'u1',
            email: 'bob@example.com',
            name: 'old.png',
            hash: 'abc123',
            size: 1200,
            mime: 'image/png',
            note_uid: 'n1',
            unreferenced_since: 1700000000 - 3600,
            delete_at: 1700000000 + 30 * 86400 - 3600,
            remaining_seconds: 30 * 86400 - 3600,
            remaining_days: 29.96,
          },
        ],
        blobs: [
          {
            kind: 'blob',
            hash: 'deadbeef12345678',
            size: 800,
            unreferenced_since: 1700000000 - 7200,
            delete_at: 1700000000 + 30 * 86400 - 7200,
            remaining_seconds: 30 * 86400 - 7200,
            remaining_days: 29.92,
          },
        ],
      },
      now,
    );
    expect(report.items).toHaveLength(2);
    expect(report.items[0]).toMatchObject({
      filename: 'old.png',
      size: 1200,
      userId: 'bob@example.com',
      noteUid: 'n1',
      id: 'abc123',
    });
    expect(report.items[0].expiresAt).toBe(1700000000 * 1000 + (30 * 86400 - 3600) * 1000);
    expect(report.items[1].filename).toContain('未引用存储');
    expect(report.items[1].id).toBe('deadbeef12345678');
    expect(report.totalCount).toBe(10);
    expect(report.totalBytes).toBe(5000);
    expect(report.dedupeSavedBytes).toBe(2000);
    expect(report.unreferencedCount).toBe(1);
    expect(report.unreferencedBytes).toBe(1200);
    expect(report.retentionDays).toBe(30);
  });

  it('reads the real /api/admin/settings and /api/admin/registration payloads', () => {
    const raw = {
      registration_mode: 'email_code',
      registration_modes: [{ id: 'open' }],
      smtp: {
        host: 'smtp.example.com',
        port: 587,
        username: 'mailer',
        from: 'noreply@example.com',
        secure: false,
        starttls: true,
        password_set: true,
        password_masked: '••••••••',
        configured: true,
      },
      smtp_configured: true,
      setup_completed: true,
    };
    const settings = normalizeAdminSettings(raw);
    expect(settings).toEqual({
      mode: 'email',
      smtp: {
        host: 'smtp.example.com',
        port: 587,
        username: 'mailer',
        password: '',
        from: 'noreply@example.com',
        secure: false,
      },
      smtpConfigured: true,
      setupCompleted: true,
    });
    expect(normalizeRegistrationSettings(raw).mode).toBe('email');
  });

  it('reads the real admin activity, user, invite and cleanup payloads', () => {
    const events = normalizeActivity({
      events: [
        { id: 7, created_at: 1700000000, kind: 'login', actor: 'a@example.com', user_id: 'u1', detail: '浏览器登录' },
        { id: 8, created_at: 1700000001, kind: 'admin_user_update', actor: 'a@example.com', user_id: 'u1', detail: '更新用户' },
      ],
      total: 2,
    });
    expect(events[0]).toMatchObject({
      id: '7',
      action: 'login',
      actor: 'a@example.com',
      detail: '浏览器登录',
      createdAt: 1700000000000,
    });
    const users = normalizeUsers({
      users: [
        {
          user_id: 'u1',
          email: 'a@example.com',
          role: 'admin',
          is_admin: true,
          disabled: false,
          created_at: 1700000000,
          last_active_at: 1700000100,
          device_count: 2,
          session_count: 3,
          note_count: 4,
        },
      ],
      total: 1,
    });
    expect(users[0]).toMatchObject({
      id: 'u1',
      email: 'a@example.com',
      isAdmin: true,
      disabled: false,
      deviceCount: 2,
      sessionCount: 3,
      noteCount: 4,
    });
    const invites = normalizeInvites({
      invites: [
        {
          code: 'ABCD-EFGH',
          created_by: 'a@example.com',
          created_at: 1700000000,
          expires_at: null,
          max_uses: 0,
          unlimited: true,
          uses: 2,
          revoked: false,
          note: 'team',
          status: 'active',
        },
      ],
    });
    expect(invites[0]).toMatchObject({ code: 'ABCD-EFGH', maxUses: null, expiresAt: null, uses: 2 });
    expect(
      normalizeCleanupResult({
        ok: true,
        forced: true,
        removed_attachments: 3,
        removed_blobs: 2,
        reclaimed_bytes: 999,
      }),
    ).toEqual({ removedAttachments: 3, removedBlobs: 2, freedBytes: 999 });
  });
});

describe('createAdminApi transport', () => {
  it('sends the bearer token and routes admin endpoints', async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const fetchImpl: FetchLike = async (url, init) => {
      calls.push({ url, init });
      if (url.includes('/api/admin/users')) return jsonResponse({ users: [] });
      if (url.includes('/api/admin/invites/CODE%201')) return jsonResponse({ ok: true });
      if (url.includes('/api/admin/smtp/test')) return jsonResponse({ ok: true, message: '已发送' });
      return jsonResponse({});
    };
    const host = fakeHost(fetchImpl);
    const api = createAdminApi(host);

    await api.overview('7d');
    await api.users();
    await api.updateUser('u1', { disabled: true });
    await api.resetUserPassword('u1', 'newsecret1');
    await api.resetUserPassword('u1', 'anotherpass1');
    await api.deleteUser('u1');
    await api.createInvite({ expiresInSeconds: 3600, maxUses: 3, note: '团队' });
    await api.revokeInvite('CODE 1');
    await api.saveRegistration({
      mode: 'email',
      smtp: {
        host: 'smtp.example.com',
        port: 587,
        username: 'u',
        password: 'secret',
        from: 'a@example.com',
        secure: false,
      },
    });
    const test = await api.testSmtp('to@example.com');
    expect(test.ok).toBe(true);

    expect(calls[0].url).toBe('http://127.0.0.1:8787/api/admin/overview?range=7d');
    expect((calls[0].init?.headers as Record<string, string>).authorization).toBe('Bearer za1.access');
    expect(calls[1].url).toBe('http://127.0.0.1:8787/api/admin/users');
    const patch = calls.find(call => call.init?.method === 'PATCH')!;
    expect(patch.url).toBe('http://127.0.0.1:8787/api/admin/users/u1');
    expect(JSON.parse(String(patch.init?.body))).toEqual({ disabled: true });
    const resets = calls.filter(call => call.url.endsWith('/reset-password'));
    expect(resets).toHaveLength(2);
    expect(JSON.parse(String(resets[0].init?.body))).toEqual({ password: 'newsecret1' });
    expect(JSON.parse(String(resets[1].init?.body))).toEqual({ password: 'anotherpass1' });
    const del = calls.find(call => call.init?.method === 'DELETE' && call.url.includes('/users/'))!;
    expect(del.url).toBe('http://127.0.0.1:8787/api/admin/users/u1');
    const inviteCreate = calls.find(call => call.init?.method === 'POST' && call.url.endsWith('/invites'))!;
    expect(JSON.parse(String(inviteCreate.init?.body))).toEqual({
      expires_in_secs: 3600,
      max_uses: 3,
      note: '团队',
    });
    const revoke = calls.find(call => call.init?.method === 'DELETE' && call.url.includes('/invites/'))!;
    expect(revoke.url).toBe('http://127.0.0.1:8787/api/admin/invites/CODE%201');
    const reg = calls.find(call => call.init?.method === 'PUT' && call.url.endsWith('/registration'))!;
    const regBody = JSON.parse(String(reg.init?.body));
    expect(regBody.registration_mode).toBe('email_code');
    expect(regBody.mode).toBeUndefined();
    expect(regBody.smtp).toMatchObject({
      host: 'smtp.example.com',
      port: 587,
      from: 'a@example.com',
      secure: false,
      starttls: true,
      password: 'secret',
    });
    expect(calls[calls.length - 1].url).toBe('http://127.0.0.1:8787/api/admin/smtp/test');
  });

  it('refreshes once on 401 and retries with the rotated access token', async () => {
    let adminCalls = 0;
    const fetchImpl = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.endsWith('/api/auth/refresh')) return jsonResponse(TOKENS);
      adminCalls += 1;
      const auth = (init?.headers as Record<string, string>).authorization;
      if (adminCalls === 1) return jsonResponse({ error: 'invalid_token' }, 401);
      expect(auth).toBe('Bearer za1.new');
      return jsonResponse({ total_notes: 3 });
    });
    saveSession({ ...SESSION });
    const host: AdminHost = {
      fetchImpl,
      origin: 'http://127.0.0.1:8787',
      getSession: () => SESSION,
      setSession: vi.fn(),
      onSessionLost: vi.fn(),
    };
    const api = createAdminApi(host);
    const overview = await api.overview('24h');
    expect(overview.totalNotes).toBe(3);
    expect(host.setSession).toHaveBeenCalledWith(expect.objectContaining({ access: 'za1.new' }));
  });

  it('surfaces forbidden errors and network failures', async () => {
    const forbidden = createAdminApi(
      fakeHost(async () => jsonResponse({ error: 'forbidden', message: '需要管理员权限' }, 403)),
    );
    await expect(forbidden.users()).rejects.toMatchObject({
      code: 'forbidden',
      message: '需要管理员权限',
      status: 403,
    });
    try {
      await forbidden.users();
    } catch (cause) {
      expect(isForbiddenError(cause)).toBe(true);
    }

    const offline = createAdminApi(
      fakeHost(async () => {
        throw new TypeError('failed to fetch');
      }),
    );
    await expect(offline.overview()).rejects.toMatchObject({ code: 'network_error' });
  });

  it('updates admin settings with only the changed fields and reads the view back', async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const api = createAdminApi(
      fakeHost(async (url, init) => {
        calls.push({ url, init });
        if (url.endsWith('/api/admin/settings') && init?.method === 'PUT') {
          return jsonResponse({
            registration_mode: 'invite',
            smtp: { host: '', port: 587, username: '', from: '', secure: false, starttls: true, configured: false },
            smtp_configured: false,
            setup_completed: true,
            ok: true,
          });
        }
        if (url.endsWith('/api/admin/attachments/cleanup')) {
          return jsonResponse({ removed_attachments: 1, removed_blobs: 1, reclaimed_bytes: 10 });
        }
        return jsonResponse({});
      }),
    );
    const saved = await api.saveSettings({ mode: 'invite' });
    expect(saved.mode).toBe('invite');
    expect(saved.smtpConfigured).toBe(false);
    expect(saved.setupCompleted).toBe(true);
    const put = calls.find(call => call.init?.method === 'PUT')!;
    expect(JSON.parse(String(put.init?.body))).toEqual({ registration_mode: 'invite' });

    const cleanup = await api.cleanupAttachments(true);
    expect(cleanup.removedAttachments).toBe(1);
    const cleanupCall = calls.find(call => call.url.endsWith('/attachments/cleanup'))!;
    expect(JSON.parse(String(cleanupCall.init?.body))).toEqual({ force: true });
  });

  it('probes admin access through /api/auth/me with an overview fallback', async () => {
    const adminMe = createAdminApi(
      fakeHost(async () => jsonResponse({ role: 'admin', is_admin: true })),
    );
    expect(await adminMe.checkAccess()).toBe(true);

    const memberMe = createAdminApi(
      fakeHost(async () => jsonResponse({ role: 'user', is_admin: false })),
    );
    expect(await memberMe.checkAccess()).toBe(false);

    const legacy = createAdminApi(
      fakeHost(async url =>
        url.includes('/api/auth/me')
          ? jsonResponse({ error: 'not_found' }, 404)
          : jsonResponse({ total_notes: 0 }),
      ),
    );
    expect(await legacy.checkAccess()).toBe(true);

    const calls: string[] = [];
    const realMe = createAdminApi(
      fakeHost(async url => {
        calls.push(url);
        return jsonResponse({ user_id: 'u1', email: 'a@example.com', role: 'admin', is_admin: true });
      }),
    );
    expect(await realMe.checkAccess()).toBe(true);
    expect(calls[0]).toBe('http://127.0.0.1:8787/api/auth/me');

    const forbidden = createAdminApi(
      fakeHost(async () => jsonResponse({ error: 'forbidden', message: 'no' }, 403)),
    );
    expect(await forbidden.checkAccess()).toBe(false);

    const offline = createAdminApi(
      fakeHost(async () => {
        throw new TypeError('offline');
      }),
    );
    await expect(offline.checkAccess()).rejects.toMatchObject({ code: 'network_error' });
  });
});

describe('createSetupApi', () => {
  it('reads setup status, tolerates missing setup endpoints and completes setup', async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const api = createSetupApi({
      origin: 'http://127.0.0.1:8787',
      fetchImpl: async (url, init) => {
        calls.push({ url, init });
        if (url.endsWith('/api/setup/status')) {
          return jsonResponse({ needs_setup: calls.length === 1 });
        }
        return jsonResponse({ ok: true });
      },
    });
    expect(await api.status()).toEqual({ needsSetup: true, supported: true });
    expect(await api.status()).toEqual({ needsSetup: false, supported: true });

    await api.complete({
      email: 'admin@example.com',
      password: 'supersecret',
      mode: 'invite',
      smtp: {
        host: 'smtp.example.com',
        port: 465,
        username: 'mailer',
        password: 'pw',
        from: 'noreply@example.com',
        secure: true,
      },
    });
    const completeCall = calls.find(call => call.url.endsWith('/api/setup/complete'))!;
    expect(completeCall.init?.method).toBe('POST');
    const body = JSON.parse(String(completeCall.init?.body));
    expect(body).toMatchObject({
      admin_email: 'admin@example.com',
      admin_password: 'supersecret',
      registration_mode: 'invite',
      device_name: '浏览器',
      platform: 'web',
    });
    expect(body.email).toBeUndefined();
    expect(typeof body.device_id).toBe('string');
    expect(body.smtp).toMatchObject({ host: 'smtp.example.com', port: 465, secure: true, starttls: false });
  });

  it('treats a 404 status endpoint as an older server without setup', async () => {
    const api = createSetupApi({
      origin: 'http://127.0.0.1:8787',
      fetchImpl: async () => jsonResponse({ error: 'not_found' }, 404),
    });
    expect(await api.status()).toEqual({ needsSetup: false, supported: false });
  });

  it('surfaces completion errors and reports missing setup smtp test support', async () => {
    const api = createSetupApi({
      origin: 'http://127.0.0.1:8787',
      fetchImpl: async url => {
        if (url.endsWith('/api/setup/complete')) {
          return jsonResponse({ error: 'conflict', message: 'already initialized' }, 409);
        }
        return jsonResponse({ error: 'not_found' }, 404);
      },
    });
    await expect(
      api.complete({
        email: 'a@example.com',
        password: 'password1',
        mode: 'open',
        smtp: { host: '', port: 587, username: '', password: '', from: '', secure: false },
      }),
    ).rejects.toMatchObject({ status: 409, message: 'already initialized' });
    await expect(
      api.testSmtp('to@example.com', {
        host: 'h',
        port: 587,
        username: '',
        password: '',
        from: 'f@example.com',
        secure: false,
      }),
    ).rejects.toMatchObject({ code: 'not_supported' });
  });
});
