// tests/services/recent-activity.test.ts
//
// v0.5 M4 4b — Recent Activity builder 行為測試（真 PG）。
// 覆蓋：rollup 過濾（active + 有 capture）、project scope 隔離、updated_at desc + limit、
// row 欄位正確性、短對話過濾、token budget 三步（先丟最舊列→縮摘要→再丟列）、__personal__ ForbiddenError。
//
// 慣例照 tests/services/discovery-tokens.test.ts 案 5：TEST_PREFIX、裸 SQL seed、
// afterEach 自清、afterAll 關連線。

import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { drizzle } from 'drizzle-orm/postgres-js';
import { connectTestDb, type Sql } from '../helpers/db.js';
import { estimateDiscoveryTokens } from '../../src/services/capture-llm.js';
import {
  buildRecentActivity,
  renderRecentActivityText,
  renderRecentObservationRow,
  type RecentActivityRow,
} from '../../src/services/recent-activity.js';
import { refineDelete } from '../../src/services/refine.js';
import { ForbiddenError, InvalidArgumentError } from '../../src/services/errors.js';

const TEST_PREFIX = `ract-${randomUUID().slice(0, 8)}`;

interface SeedRollupInput {
  projectId: string;
  summary: string;
  discoveryTokens?: number; // 省略 = capture 不含 discovery_tokens key（測 fallback 0）
  // legacy metadata 欄位：builder 不得再用它推 observationIds/count。
  observationIds?: string[];
  updatedAt?: Date;
  status?: string; // 預設 'active'
}

async function seedRollup(sql: Sql, input: SeedRollupInput): Promise<string> {
  const sessionId = `session-${randomUUID()}`;
  const capture: Record<string, unknown> = {
    version: '0.5',
    session_id: sessionId,
    observation_ids: input.observationIds ?? [],
    model: 'test',
    spool_offsets: [],
    summarize_count: 1,
  };
  if (input.discoveryTokens !== undefined) {
    capture.discovery_tokens = input.discoveryTokens;
  }
  const updatedAt = input.updatedAt ?? new Date();
  const rows = await sql<{ id: string }[]>`
    INSERT INTO project_memories (
      project_id, type, summary, status, metadata,
      idempotency_key, writer_host, created_at, updated_at
    )
    VALUES (
      ${input.projectId},
      'session',
      ${input.summary},
      ${input.status ?? 'active'},
      ${JSON.stringify({ capture })}::jsonb,
      ${`capture:v05:${input.projectId}:${sessionId}`},
      'vitest',
      ${updatedAt.toISOString()}::timestamptz,
      ${updatedAt.toISOString()}::timestamptz
    )
    RETURNING id
  `;
  return rows[0].id;
}

async function seedObservation(
  sql: Sql,
  input: {
    projectId: string;
    rollupMemoryId: string;
    observedAt: Date;
    sessionId?: string;
    status?: 'active' | 'archived';
    title?: string;
  }
): Promise<string> {
  const sessionId = input.sessionId ?? `session-${randomUUID()}`;
  const title = input.title ?? `recent activity observation ${input.observedAt.toISOString()}`;
  const rows = await sql<{ id: string }[]>`
    INSERT INTO observations (
      project_id,
      session_id,
      rollup_memory_id,
      type,
      title,
      subtitle,
      narrative,
      discovery_tokens,
      source_hook,
      content_hash,
      writer_host,
      status,
      metadata,
      observed_at
    )
    VALUES (
      ${input.projectId},
      ${sessionId},
      ${input.rollupMemoryId},
      'feature',
      ${title},
      ${`subtitle ${title}`},
      ${`narrative ${title}`},
      7,
      'vitest',
      ${`recent-activity-test-${randomUUID()}`},
      'vitest',
      ${input.status ?? 'active'},
      ${JSON.stringify({ test: 'recent-activity-service' })}::jsonb,
      ${input.observedAt.toISOString()}::timestamptz
    )
    RETURNING id
  `;
  return rows[0].id;
}

async function seedObservations(
  sql: Sql,
  input: {
    projectId: string;
    rollupMemoryId: string;
    count: number;
    startAt?: Date;
  }
): Promise<string[]> {
  const startAt = input.startAt ?? new Date('2026-07-01T00:00:00.000Z');
  const ids: string[] = [];
  for (let i = 0; i < input.count; i += 1) {
    ids.push(
      await seedObservation(sql, {
        projectId: input.projectId,
        rollupMemoryId: input.rollupMemoryId,
        observedAt: new Date(startAt.getTime() + i * 1000),
      })
    );
  }
  return ids;
}

/** 手動 memory：metadata 無 capture key，builder 應排除。 */
async function seedManual(sql: Sql, projectId: string, summary: string): Promise<string> {
  const rows = await sql<{ id: string }[]>`
    INSERT INTO project_memories (project_id, type, summary, status, metadata, writer_host)
    VALUES (${projectId}, 'session', ${summary}, 'active', ${'{}'}::jsonb, 'vitest')
    RETURNING id
  `;
  return rows[0].id;
}

async function cleanup(sql: Sql): Promise<void> {
  await sql`DELETE FROM observations WHERE project_id LIKE ${TEST_PREFIX + '%'}`;
  await sql`DELETE FROM project_memories WHERE project_id LIKE ${TEST_PREFIX + '%'}`;
}

/** 預算口徑：估「實際注入的整段文字」（含標頭與不可信資料提示），不是 rows 的 JSON。 */
function renderedTokens(projectId: string, rows: RecentActivityRow[]): number {
  return estimateDiscoveryTokens(renderRecentActivityText(projectId, rows));
}

describe('buildRecentActivity (integration, real PG)', () => {
  let sql: Sql;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let db: any;

  beforeAll(async () => {
    sql = await connectTestDb();
    db = drizzle(sql);
  });

  afterEach(async () => {
    await cleanup(sql);
  });

  afterAll(async () => {
    if (sql) await sql.end();
  });

  it('只回 active 且有 metadata.capture 的 rollup（archived 排除、manual 排除）', async () => {
    const projectId = `${TEST_PREFIX}-filter`;
    const rollupId = await seedRollup(sql, { projectId, summary: 'active rollup', discoveryTokens: 42 });
    await seedRollup(sql, { projectId, summary: 'archived rollup', discoveryTokens: 7, status: 'archived' });
    await seedManual(sql, projectId, 'manual memory without capture');

    const result = await buildRecentActivity(db, { projectId });

    expect(result.rows.map((r) => r.id)).toEqual([rollupId]);
  });

  it('project scope 隔離：他 project 的 rollup 不出現', async () => {
    const projectId = `${TEST_PREFIX}-scope-a`;
    const otherId = `${TEST_PREFIX}-scope-b`;
    const mine = await seedRollup(sql, { projectId, summary: 'mine', discoveryTokens: 10 });
    await seedRollup(sql, { projectId: otherId, summary: 'theirs', discoveryTokens: 20 });

    const result = await buildRecentActivity(db, { projectId });

    expect(result.rows.map((r) => r.id)).toEqual([mine]);
  });

  it('updated_at DESC 排序 + limit 生效', async () => {
    const projectId = `${TEST_PREFIX}-order`;
    const base = Date.parse('2026-07-01T00:00:00.000Z');
    const oldId = await seedRollup(sql, {
      projectId,
      summary: 'oldest',
      discoveryTokens: 1,
      updatedAt: new Date(base),
    });
    const midId = await seedRollup(sql, {
      projectId,
      summary: 'middle',
      discoveryTokens: 2,
      updatedAt: new Date(base + 60_000),
    });
    const newId = await seedRollup(sql, {
      projectId,
      summary: 'newest',
      discoveryTokens: 3,
      updatedAt: new Date(base + 120_000),
    });

    const all = await buildRecentActivity(db, { projectId });
    expect(all.rows.map((r) => r.id)).toEqual([newId, midId, oldId]);

    const limited = await buildRecentActivity(db, { projectId, limit: 2 });
    expect(limited.rows.map((r) => r.id)).toEqual([newId, midId]);
  });

  it('row 欄位齊全與正確（ISO updatedAt、excerpt 截斷、count、discoveryTokens 讀值）', async () => {
    const projectId = `${TEST_PREFIX}-fields`;
    const longSummary = 'A'.repeat(310); // 310 > 300 → 截斷加 '…'
    const updatedAt = new Date('2026-07-05T12:34:56.000Z');
    const legacyMetadataIds = [randomUUID(), randomUUID(), randomUUID()];
    const id = await seedRollup(sql, {
      projectId,
      summary: longSummary,
      discoveryTokens: 555,
      observationIds: legacyMetadataIds,
      updatedAt,
    });
    const lateObsId = await seedObservation(sql, {
      projectId,
      rollupMemoryId: id,
      observedAt: new Date('2026-07-05T12:02:00.000Z'),
      title: 'late active observation',
    });
    const earlyObsId = await seedObservation(sql, {
      projectId,
      rollupMemoryId: id,
      observedAt: new Date('2026-07-05T12:00:00.000Z'),
      title: 'early active observation',
    });
    await seedObservation(sql, {
      projectId,
      rollupMemoryId: id,
      observedAt: new Date('2026-07-05T12:01:00.000Z'),
      status: 'archived',
      title: 'archived observation ignored',
    });

    const result = await buildRecentActivity(db, { projectId });
    const row = result.rows.find((r) => r.id === id);

    expect(row).toBeDefined();
    expect(row?.updatedAt).toBe('2026-07-05T12:34:56.000Z');
    expect(row?.summaryExcerpt).toBe(`${'A'.repeat(300)}…`);
    expect(row?.summaryExcerpt.length).toBe(301);
    expect(row?.observationIds).toEqual([earlyObsId, lateObsId]);
    expect(row?.observationCount).toBe(2);
    expect(row?.discoveryTokens).toBe(555);
  });

  it('refine_delete 後 Recent Activity 只回 active observation ids（跨 PR 整合）', async () => {
    const projectId = `${TEST_PREFIX}-refine-active`;
    const rollupId = await seedRollup(sql, {
      projectId,
      summary: 'rollup with observations',
      discoveryTokens: 11,
    });
    const deletedId = await seedObservation(sql, {
      projectId,
      rollupMemoryId: rollupId,
      observedAt: new Date('2026-07-05T12:00:00.000Z'),
      title: 'to be deleted',
    });
    const survivorId = await seedObservation(sql, {
      projectId,
      rollupMemoryId: rollupId,
      observedAt: new Date('2026-07-05T12:01:00.000Z'),
      title: 'survivor',
    });

    await refineDelete(db, { projectId, target: 'observation', id: deletedId });

    const result = await buildRecentActivity(db, { projectId });

    expect(result.rows.find((r) => r.id === rollupId)?.observationIds).toEqual([survivorId]);
    expect(result.rows.find((r) => r.id === rollupId)?.observationCount).toBe(1);
  });

  it('短 summary 不截斷、且 metadata 缺 discovery_tokens 時 fallback 0', async () => {
    const projectId = `${TEST_PREFIX}-fallback`;
    const id = await seedRollup(sql, { projectId, summary: 'short one' }); // 無 discoveryTokens

    const result = await buildRecentActivity(db, { projectId });
    const row = result.rows.find((r) => r.id === id);

    expect(row?.summaryExcerpt).toBe('short one');
    expect(row?.discoveryTokens).toBe(0);
    expect(row?.observationCount).toBe(0);
    expect(row?.observationIds).toEqual([]);
  });

  it('預設最多回 10 列（候選超過時取最新 10 列）', async () => {
    const projectId = `${TEST_PREFIX}-default-limit`;
    const base = Date.parse('2026-07-01T00:00:00.000Z');
    const ids: string[] = [];
    for (let i = 0; i < 12; i += 1) {
      ids.push(
        await seedRollup(sql, {
          projectId,
          summary: `rollup ${i}`,
          updatedAt: new Date(base + i * 60_000),
        })
      );
    }

    const result = await buildRecentActivity(db, { projectId });

    expect(result.rows.map((r) => r.id)).toEqual(ids.slice(2).reverse());
  });

  it('短對話過濾：active observation 少於門檻的 rollup 不列，且先過濾再套 limit', async () => {
    const projectId = `${TEST_PREFIX}-min-obs`;
    const base = Date.parse('2026-07-01T00:00:00.000Z');
    // 新到舊：short(2 obs) → bigNew(3 obs) → short(0 obs) → bigOld(3 obs)
    const bigOld = await seedRollup(sql, { projectId, summary: 'big old', updatedAt: new Date(base) });
    const shortMid = await seedRollup(sql, {
      projectId,
      summary: 'short mid',
      updatedAt: new Date(base + 60_000),
    });
    const bigNew = await seedRollup(sql, {
      projectId,
      summary: 'big new',
      updatedAt: new Date(base + 120_000),
    });
    const shortNew = await seedRollup(sql, {
      projectId,
      summary: 'short new',
      updatedAt: new Date(base + 180_000),
    });
    await seedObservations(sql, { projectId, rollupMemoryId: bigOld, count: 3 });
    await seedObservations(sql, { projectId, rollupMemoryId: bigNew, count: 3 });
    await seedObservations(sql, { projectId, rollupMemoryId: shortNew, count: 2 });
    expect(shortMid).toBeTruthy();

    const result = await buildRecentActivity(db, { projectId, limit: 2, minObservations: 3 });

    // 若先套 limit 再過濾，只會剩 bigNew 一列；先過濾才拿得到兩列。
    expect(result.rows.map((r) => r.id)).toEqual([bigNew, bigOld]);
  });

  it('短對話過濾：archived observation 不計入門檻', async () => {
    const projectId = `${TEST_PREFIX}-min-obs-archived`;
    const base = Date.parse('2026-07-01T00:00:00.000Z');
    const padded = await seedRollup(sql, {
      projectId,
      summary: 'padded by archived',
      updatedAt: new Date(base + 60_000),
    });
    const real = await seedRollup(sql, { projectId, summary: 'real', updatedAt: new Date(base) });
    await seedObservations(sql, { projectId, rollupMemoryId: real, count: 3 });
    await seedObservations(sql, { projectId, rollupMemoryId: padded, count: 2 });
    await seedObservation(sql, {
      projectId,
      rollupMemoryId: padded,
      observedAt: new Date('2026-07-02T00:00:00.000Z'),
      status: 'archived',
    });

    const result = await buildRecentActivity(db, { projectId, minObservations: 3 });

    expect(result.rows.map((r) => r.id)).toEqual([real]);
  });

  it('短對話過濾：全部都低於門檻時退回不過濾（新專案不會變成完全沒有注入）', async () => {
    const projectId = `${TEST_PREFIX}-min-obs-fallback`;
    const base = Date.parse('2026-07-01T00:00:00.000Z');
    const older = await seedRollup(sql, { projectId, summary: 'older', updatedAt: new Date(base) });
    const newer = await seedRollup(sql, {
      projectId,
      summary: 'newer',
      updatedAt: new Date(base + 60_000),
    });
    await seedObservations(sql, { projectId, rollupMemoryId: newer, count: 1 });

    const result = await buildRecentActivity(db, { projectId, minObservations: 3 });

    expect(result.rows.map((r) => r.id)).toEqual([newer, older]);
  });

  it('門檻在資料庫裡篩：達標的 rollup 排在 40 場短對話之後也找得到（不退回短對話）', async () => {
    const projectId = `${TEST_PREFIX}-min-obs-deep`;
    const base = Date.parse('2026-07-01T00:00:00.000Z');
    const big = await seedRollup(sql, { projectId, summary: 'big but old', updatedAt: new Date(base) });
    await seedObservations(sql, { projectId, rollupMemoryId: big, count: 3 });
    for (let i = 1; i <= 40; i += 1) {
      await seedRollup(sql, {
        projectId,
        summary: `short ${i}`,
        updatedAt: new Date(base + i * 60_000),
      });
    }

    const result = await buildRecentActivity(db, { projectId, minObservations: 3 });

    expect(result.rows.map((r) => r.id)).toEqual([big]);
  });

  it('門檻只數本專案的 observation：誤連進來的別專案觀察不能幫忙湊數', async () => {
    const projectId = `${TEST_PREFIX}-min-obs-xproj`;
    const otherProjectId = `${TEST_PREFIX}-min-obs-xproj-other`;
    const base = Date.parse('2026-07-01T00:00:00.000Z');
    const padded = await seedRollup(sql, {
      projectId,
      summary: 'padded by another project',
      updatedAt: new Date(base + 60_000),
    });
    const real = await seedRollup(sql, { projectId, summary: 'real', updatedAt: new Date(base) });
    await seedObservations(sql, { projectId, rollupMemoryId: real, count: 3 });
    await seedObservations(sql, { projectId, rollupMemoryId: padded, count: 2 });
    await seedObservation(sql, {
      projectId: otherProjectId,
      rollupMemoryId: padded,
      observedAt: new Date('2026-07-02T00:00:00.000Z'),
    });

    const result = await buildRecentActivity(db, { projectId, minObservations: 3 });

    expect(result.rows.map((r) => r.id)).toEqual([real]);

    const unfiltered = await buildRecentActivity(db, { projectId, minObservations: 0 });
    expect(unfiltered.rows.find((r) => r.id === padded)?.observationCount).toBe(2);
  });

  it('minObservations 預設 10：9 筆的不列、10 筆的列', async () => {
    const projectId = `${TEST_PREFIX}-min-obs-default`;
    const base = Date.parse('2026-07-01T00:00:00.000Z');
    const nine = await seedRollup(sql, {
      projectId,
      summary: 'nine',
      updatedAt: new Date(base + 60_000),
    });
    const ten = await seedRollup(sql, { projectId, summary: 'ten', updatedAt: new Date(base) });
    await seedObservations(sql, { projectId, rollupMemoryId: nine, count: 9 });
    await seedObservations(sql, { projectId, rollupMemoryId: ten, count: 10 });

    const result = await buildRecentActivity(db, { projectId });

    expect(result.rows.map((r) => r.id)).toEqual([ten]);
  });

  it('budget 口徑是渲染文字：observation ids 再多也不佔預算', async () => {
    const projectId = `${TEST_PREFIX}-budget-rendered`;
    const r1 = await seedRollup(sql, { projectId, summary: 'r1' });
    const r2 = await seedRollup(sql, { projectId, summary: 'r2' });
    await seedObservations(sql, { projectId, rollupMemoryId: r1, count: 12 });
    await seedObservations(sql, { projectId, rollupMemoryId: r2, count: 12 });

    const full = await buildRecentActivity(db, { projectId, tokenBudget: 10_000_000 });
    const budget = renderedTokens(projectId, full.rows);
    // 前提：舊口徑（rows 的 JSON，含 24 個 uuid）遠超這個預算。
    expect(estimateDiscoveryTokens(JSON.stringify(full.rows))).toBeGreaterThan(budget);

    const result = await buildRecentActivity(db, { projectId, tokenBudget: budget });

    expect(result.rows.length).toBe(2);
    expect(result.rows.every((r) => r.observationIds.length === 12)).toBe(true);
  });

  it('budget 第一步：超過時先丟最舊列（保留到 3 列為止），摘要不縮', async () => {
    const projectId = `${TEST_PREFIX}-budget-drop-first`;
    const base = Date.parse('2026-07-01T00:00:00.000Z');
    const longSummary = (tag: string) => `${tag} ${'長摘要內容 very long summary text '.repeat(12)}`;
    const ids: string[] = [];
    for (let i = 0; i < 5; i += 1) {
      ids.push(
        await seedRollup(sql, {
          projectId,
          summary: longSummary(`r${i}`),
          updatedAt: new Date(base + i * 60_000),
        })
      );
    }
    const newestFirst = [...ids].reverse();

    const full = await buildRecentActivity(db, { projectId, tokenBudget: 10_000_000 });
    expect(full.rows.map((r) => r.id)).toEqual(newestFirst);
    // budget = 最新 4 列剛好放得下 → 只丟最舊 1 列。
    const budget = renderedTokens(projectId, full.rows.slice(0, 4));
    expect(renderedTokens(projectId, full.rows)).toBeGreaterThan(budget);

    const result = await buildRecentActivity(db, { projectId, tokenBudget: budget });

    expect(result.rows.map((r) => r.id)).toEqual(newestFirst.slice(0, 4));
    expect(result.rows.map((r) => r.summaryExcerpt)).toEqual(
      full.rows.slice(0, 4).map((r) => r.summaryExcerpt)
    );
  });

  it('budget 第二步：剩 3 列仍超過時才把摘要縮到 120，不再丟列', async () => {
    const projectId = `${TEST_PREFIX}-budget-shrink`;
    const base = Date.parse('2026-07-01T00:00:00.000Z');
    const longSummary = (tag: string) => `${tag} ${'長摘要內容 very long summary text '.repeat(12)}`;
    const ids: string[] = [];
    for (let i = 0; i < 5; i += 1) {
      ids.push(
        await seedRollup(sql, {
          projectId,
          summary: longSummary(`r${i}`),
          updatedAt: new Date(base + i * 60_000),
        })
      );
    }
    const newestFirst = [...ids].reverse();

    const full = await buildRecentActivity(db, { projectId, tokenBudget: 10_000_000 });
    const top3 = full.rows.slice(0, 3);
    const shrunkTop3 = top3.map((r) => ({
      ...r,
      summaryExcerpt: `${r.summaryExcerpt.slice(0, 120)}…`,
    }));
    const shrunkTokens = renderedTokens(projectId, shrunkTop3);
    expect(shrunkTokens).toBeLessThan(renderedTokens(projectId, top3)); // 前提：縮摘要確實省 token

    // budget 落在「3 列完整摘要放不下、3 列縮摘要放得下」的區間 → 恰好停在第二步。
    const budget = Math.floor((shrunkTokens + renderedTokens(projectId, top3)) / 2);
    const result = await buildRecentActivity(db, { projectId, tokenBudget: budget });

    expect(result.rows.map((r) => r.id)).toEqual(newestFirst.slice(0, 3));
    expect(result.rows.every((r) => r.summaryExcerpt.length === 121)).toBe(true); // 120 + '…'
  });

  it('budget 第三步：縮摘要後仍超過，繼續從最舊列丟，留下的是縮短版摘要', async () => {
    const projectId = `${TEST_PREFIX}-budget-drop-last`;
    const base = Date.parse('2026-07-01T00:00:00.000Z');
    const longSummary = (tag: string) => `${tag} ${'長摘要內容 very long summary text '.repeat(12)}`;
    const ids: string[] = [];
    for (let i = 0; i < 4; i += 1) {
      ids.push(
        await seedRollup(sql, {
          projectId,
          summary: longSummary(`r${i}`),
          updatedAt: new Date(base + i * 60_000),
        })
      );
    }
    const newestFirst = [...ids].reverse();

    const full = await buildRecentActivity(db, { projectId, tokenBudget: 10_000_000 });
    const shrunk = full.rows.map((r) => ({
      ...r,
      summaryExcerpt: `${r.summaryExcerpt.slice(0, 120)}…`,
    }));
    // budget = 只放得下最新 2 列的縮短版 → 3 列縮短版放不下、2 列完整版也放不下。
    const budget = renderedTokens(projectId, shrunk.slice(0, 2));
    expect(renderedTokens(projectId, shrunk.slice(0, 3))).toBeGreaterThan(budget);
    expect(renderedTokens(projectId, full.rows.slice(0, 2))).toBeGreaterThan(budget);

    const result = await buildRecentActivity(db, { projectId, tokenBudget: budget });

    expect(result.rows.map((r) => r.id)).toEqual(newestFirst.slice(0, 2));
    expect(result.rows.map((r) => r.summaryExcerpt)).toEqual(
      shrunk.slice(0, 2).map((r) => r.summaryExcerpt)
    );
  });

  it('budget 含標頭與不可信資料提示：只夠放各列本身的預算放不下整段', async () => {
    const projectId = `${TEST_PREFIX}-budget-header`;
    const base = Date.parse('2026-07-01T00:00:00.000Z');
    // 摘要要夠長：各列本身的份量遠大於標頭，丟掉一列後剩下的整段才放得進預算。
    const older = await seedRollup(sql, {
      projectId,
      summary: `older ${'摘'.repeat(200)}`,
      updatedAt: new Date(base),
    });
    const newer = await seedRollup(sql, {
      projectId,
      summary: `newer ${'摘'.repeat(200)}`,
      updatedAt: new Date(base + 60_000),
    });

    const full = await buildRecentActivity(db, { projectId, tokenBudget: 10_000_000 });
    const rowsOnly = estimateDiscoveryTokens(
      renderRecentActivityText(projectId, full.rows).split('\n').slice(2).join('\n')
    );
    expect(rowsOnly).toBeLessThan(renderedTokens(projectId, full.rows));

    const result = await buildRecentActivity(db, { projectId, tokenBudget: rowsOnly });

    // 舊口徑（只量各列）會原封不動兩列都留；整段口徑放不下，3 列以內先縮摘要。
    expect(result.rows.map((r) => r.id)).toEqual([newer, older]);
    expect(result.rows.every((r) => r.summaryExcerpt.length === 121)).toBe(true);
    expect(renderedTokens(projectId, result.rows)).toBeLessThanOrEqual(rowsOnly);
  });

  it('budget 連 1 列都放不下 → 回空 rows', async () => {
    const projectId = `${TEST_PREFIX}-budget-none`;
    await seedRollup(sql, { projectId, summary: 'x'.repeat(50) });

    const result = await buildRecentActivity(db, { projectId, tokenBudget: 1 });

    expect(result.rows).toEqual([]);
  });

  it('預設附本專案最近 30 筆 active observation 標題：新到舊、跨 rollup', async () => {
    const projectId = `${TEST_PREFIX}-titles-default`;
    const first = await seedRollup(sql, { projectId, summary: 'first rollup' });
    const second = await seedRollup(sql, { projectId, summary: 'second rollup' });
    const base = Date.parse('2026-07-01T00:00:00.000Z');
    const ids: string[] = [];
    for (let i = 0; i < 35; i += 1) {
      ids.push(
        await seedObservation(sql, {
          projectId,
          rollupMemoryId: i % 2 === 0 ? first : second,
          observedAt: new Date(base + i * 60_000),
          title: `title ${i}`,
        })
      );
    }

    const result = await buildRecentActivity(db, { projectId, minObservations: 0 });

    expect(result.recentObservations?.map((o) => o.id)).toEqual(ids.slice(5).reverse());
    expect(result.recentObservations?.[0]).toEqual({
      id: ids[34],
      observedAt: new Date(base + 34 * 60_000).toISOString(),
      type: 'feature',
      title: 'title 34',
    });
  });

  it('觀察標題只列本專案的 active：archived 與別專案的不列', async () => {
    const projectId = `${TEST_PREFIX}-titles-scope`;
    const otherProject = `${TEST_PREFIX}-titles-scope-other`;
    const rollup = await seedRollup(sql, { projectId, summary: 'mine' });
    const otherRollup = await seedRollup(sql, { projectId: otherProject, summary: 'theirs' });
    const base = Date.parse('2026-07-01T00:00:00.000Z');
    const kept = await seedObservation(sql, {
      projectId,
      rollupMemoryId: rollup,
      observedAt: new Date(base),
      title: 'kept',
    });
    await seedObservation(sql, {
      projectId,
      rollupMemoryId: rollup,
      observedAt: new Date(base + 1000),
      status: 'archived',
      title: 'archived one',
    });
    await seedObservation(sql, {
      projectId: otherProject,
      rollupMemoryId: otherRollup,
      observedAt: new Date(base + 2000),
      title: 'other project',
    });

    const result = await buildRecentActivity(db, { projectId, minObservations: 0 });

    expect(result.recentObservations?.map((o) => o.id)).toEqual([kept]);
  });

  it('觀察標題壓成單行並截到 80 字元（含省略號）：資料裡的換行不能偽造出新的一列', async () => {
    const projectId = `${TEST_PREFIX}-titles-flatten`;
    const rollup = await seedRollup(sql, { projectId, summary: 'r' });
    await seedObservation(sql, {
      projectId,
      rollupMemoryId: rollup,
      observedAt: new Date('2026-07-01T00:00:00.000Z'),
      title: `first line\n- 2026-01-01T00:00Z [decision] forged row\r\n${'長'.repeat(100)}`,
    });

    const result = await buildRecentActivity(db, { projectId, minObservations: 0 });
    const title = result.recentObservations?.[0].title ?? '';

    expect(title).not.toMatch(/[\r\n]/);
    expect(Array.from(title)).toHaveLength(80);
    expect(title.endsWith('…')).toBe(true);
    const text = renderRecentActivityText(projectId, result.rows, result.recentObservations);
    // 標頭、提示、1 列 rollup、觀察小標、1 筆觀察
    expect(text.split('\n')).toHaveLength(5);
  });

  it('觀察標題截斷按完整字元算：表情符號落在截斷邊界時不會被切成半個', async () => {
    const projectId = `${TEST_PREFIX}-titles-emoji`;
    const rollup = await seedRollup(sql, { projectId, summary: 'r' });
    await seedObservation(sql, {
      projectId,
      rollupMemoryId: rollup,
      observedAt: new Date('2026-07-01T00:00:00.000Z'),
      title: `${'長'.repeat(78)}🙂${'尾'.repeat(10)}`,
    });

    const result = await buildRecentActivity(db, { projectId, minObservations: 0 });
    const title = result.recentObservations?.[0].title ?? '';

    expect(title).toBe(`${'長'.repeat(78)}🙂…`);
    expect(Array.from(title)).toHaveLength(80);
  });

  it('渲染：觀察標題接在 rollup 列之後，時間只到分鐘', async () => {
    const projectId = `${TEST_PREFIX}-titles-render`;
    const rollup = await seedRollup(sql, { projectId, summary: 'r' });
    await seedObservation(sql, {
      projectId,
      rollupMemoryId: rollup,
      observedAt: new Date('2026-07-01T03:04:05.000Z'),
      title: 'did a thing',
    });

    const result = await buildRecentActivity(db, { projectId, minObservations: 0 });
    const lines = renderRecentActivityText(
      projectId,
      result.rows,
      result.recentObservations
    ).split('\n');

    expect(lines[3]).toBe('recent observations (newest first):');
    expect(lines[4]).toBe('- 2026-07-01T03:04Z [feature] did a thing');
    expect(renderRecentObservationRow(result.recentObservations![0])).toBe(lines[4]);
  });

  it('budget：超過時先丟最舊的觀察標題，rollup 列與摘要不動', async () => {
    const projectId = `${TEST_PREFIX}-titles-budget`;
    const rollup = await seedRollup(sql, { projectId, summary: `r ${'摘'.repeat(100)}` });
    const base = Date.parse('2026-07-01T00:00:00.000Z');
    const ids: string[] = [];
    for (let i = 0; i < 6; i += 1) {
      ids.push(
        await seedObservation(sql, {
          projectId,
          rollupMemoryId: rollup,
          observedAt: new Date(base + i * 60_000),
          title: `title ${i}`,
        })
      );
    }
    const full = await buildRecentActivity(db, {
      projectId,
      minObservations: 0,
      tokenBudget: 10_000_000,
    });
    expect(full.recentObservations).toHaveLength(6);
    // 預算剛好放得下 rollup 列＋最新 3 筆標題
    const budget = estimateDiscoveryTokens(
      renderRecentActivityText(projectId, full.rows, full.recentObservations!.slice(0, 3))
    );

    const result = await buildRecentActivity(db, {
      projectId,
      minObservations: 0,
      tokenBudget: budget,
    });

    expect(result.rows).toEqual(full.rows);
    expect(result.recentObservations?.map((o) => o.id)).toEqual(ids.slice(3).reverse());
    expect(
      estimateDiscoveryTokens(
        renderRecentActivityText(projectId, result.rows, result.recentObservations)
      )
    ).toBeLessThanOrEqual(budget);
  });

  it('budget：連一筆標題都放不下時整段不印觀察小標，之後才動 rollup 列', async () => {
    const projectId = `${TEST_PREFIX}-titles-budget-none`;
    const rollup = await seedRollup(sql, { projectId, summary: 'short' });
    await seedObservation(sql, {
      projectId,
      rollupMemoryId: rollup,
      observedAt: new Date('2026-07-01T00:00:00.000Z'),
      title: 'title',
    });
    const full = await buildRecentActivity(db, {
      projectId,
      minObservations: 0,
      tokenBudget: 10_000_000,
    });
    const rowsOnlyBudget = renderedTokens(projectId, full.rows);

    const result = await buildRecentActivity(db, {
      projectId,
      minObservations: 0,
      tokenBudget: rowsOnlyBudget,
    });

    expect(result.rows).toEqual(full.rows);
    expect(result.recentObservations).toEqual([]);
    expect(
      renderRecentActivityText(projectId, result.rows, result.recentObservations)
    ).not.toContain('recent observations');
  });

  it('budget 有算進觀察小標那一行：整段剛好放得下就留 1 筆，少 1 個估算單位就整區拿掉', async () => {
    const projectId = `${TEST_PREFIX}-titles-budget-edge`;
    const rollup = await seedRollup(sql, { projectId, summary: 'short' });
    await seedObservation(sql, {
      projectId,
      rollupMemoryId: rollup,
      observedAt: new Date('2026-07-01T00:00:00.000Z'),
      title: 'title',
    });
    const full = await buildRecentActivity(db, {
      projectId,
      minObservations: 0,
      tokenBudget: 10_000_000,
    });
    const exact = estimateDiscoveryTokens(
      renderRecentActivityText(projectId, full.rows, full.recentObservations)
    );
    // 只算「各列＋那一筆標題」、漏掉小標那一行的口徑，會比整段小。
    const withoutHeader = estimateDiscoveryTokens(
      [
        renderRecentActivityText(projectId, full.rows),
        renderRecentObservationRow(full.recentObservations![0]),
      ].join('\n')
    );
    expect(withoutHeader).toBeLessThan(exact);

    const kept = await buildRecentActivity(db, {
      projectId,
      minObservations: 0,
      tokenBudget: exact,
    });
    const dropped = await buildRecentActivity(db, {
      projectId,
      minObservations: 0,
      tokenBudget: exact - 1,
    });
    const atOldBasis = await buildRecentActivity(db, {
      projectId,
      minObservations: 0,
      tokenBudget: withoutHeader,
    });

    expect(kept.recentObservations).toHaveLength(1);
    expect(dropped.recentObservations).toEqual([]);
    expect(dropped.rows).toEqual(full.rows);
    expect(atOldBasis.recentObservations).toEqual([]);
  });

  it('recentObservations: 0 → 不附標題；負數或小數 → InvalidArgumentError', async () => {
    const projectId = `${TEST_PREFIX}-titles-off`;
    const rollup = await seedRollup(sql, { projectId, summary: 'r' });
    await seedObservation(sql, {
      projectId,
      rollupMemoryId: rollup,
      observedAt: new Date('2026-07-01T00:00:00.000Z'),
    });

    const result = await buildRecentActivity(db, {
      projectId,
      minObservations: 0,
      recentObservations: 0,
    });
    expect(result.rows).toHaveLength(1);
    expect(result.recentObservations).toEqual([]);

    await expect(
      buildRecentActivity(db, { projectId, recentObservations: -1 })
    ).rejects.toBeInstanceOf(InvalidArgumentError);
    await expect(
      buildRecentActivity(db, { projectId, recentObservations: 1.5 })
    ).rejects.toBeInstanceOf(InvalidArgumentError);
  });

  it('沒有 rollup 列時不附觀察標題（整段不注入）', async () => {
    const projectId = `${TEST_PREFIX}-titles-no-rollup`;
    const selectSpy = vi.spyOn(db, 'select');

    try {
      const result = await buildRecentActivity(db, { projectId });

      expect(result.rows).toEqual([]);
      expect(result.recentObservations).toEqual([]);
      // 只有兩次 rollup 查詢（達標的、退回不過濾的）；觀察 id 與觀察標題都不查。
      expect(selectSpy).toHaveBeenCalledTimes(2);
    } finally {
      selectSpy.mockRestore();
    }
  });

  it('__personal__ → ForbiddenError', async () => {
    await expect(buildRecentActivity(db, { projectId: '__personal__' })).rejects.toBeInstanceOf(
      ForbiddenError
    );
  });

  it('limit / tokenBudget 非正數 → InvalidArgumentError（不打 DB）', async () => {
    const projectId = `${TEST_PREFIX}-bad-args`;
    await expect(buildRecentActivity(db, { projectId, limit: -1 })).rejects.toBeInstanceOf(
      InvalidArgumentError
    );
    await expect(buildRecentActivity(db, { projectId, limit: 1.5 })).rejects.toBeInstanceOf(
      InvalidArgumentError
    );
    await expect(buildRecentActivity(db, { projectId, tokenBudget: 0 })).rejects.toBeInstanceOf(
      InvalidArgumentError
    );
    await expect(
      buildRecentActivity(db, { projectId, minObservations: -1 })
    ).rejects.toBeInstanceOf(InvalidArgumentError);
    await expect(
      buildRecentActivity(db, { projectId, minObservations: 1.5 })
    ).rejects.toBeInstanceOf(InvalidArgumentError);
  });

  it('updated_at 相同時以 id DESC tie-break，順序穩定', async () => {
    const projectId = `${TEST_PREFIX}-tiebreak`;
    const sameTime = '2026-07-07T03:00:00.000Z';
    const a = await seedRollup(sql, { projectId, summary: 'a' });
    const b = await seedRollup(sql, { projectId, summary: 'b' });
    await sql`UPDATE project_memories SET updated_at = ${sameTime}::timestamptz WHERE id IN (${a}, ${b})`;

    const result = await buildRecentActivity(db, { projectId });
    const expected = [a, b].sort().reverse(); // uuid 文字序 DESC
    expect(result.rows.map((r) => r.id)).toEqual(expected);
  });
});
