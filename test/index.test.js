import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  DEFAULT_POLICY,
  decide,
  ledgerKey,
  nextLocalMidnight,
  nextRestMs,
  normalizeTarget,
  record,
  restUntil,
  startOfLocalDay,
  withinWorkingHours,
} from '../src/index.js';

const TZ = 'UTC';
// 2026-06-01 10:00:00 UTC — a Monday, inside office hours.
const TEN_AM = Date.UTC(2026, 5, 1, 10, 0, 0);
const MIDNIGHT = Date.UTC(2026, 5, 1, 0, 0, 0);

const policy = {
  timeZone: TZ,
  restMinMs: 1000,
  restMaxMs: 2000,
  defaultDailyCap: 3,
  dailyCaps: { 'mail:send': 1 },
  workingHours: { startHour: 8, endHour: 18 },
};

describe('normalizeTarget / ledgerKey', () => {
  it('strips query strings, trailing slashes and case', () => {
    assert.equal(normalizeTarget('https://Example.com/Page/?ref=abc'), 'example.com/page');
    assert.equal(normalizeTarget('https://example.com/page'), 'example.com/page');
    assert.equal(normalizeTarget('https://example.com/'), 'example.com');
  });

  it('keys on action plus target', () => {
    assert.equal(ledgerKey({ action: 'mail:send', target: 'https://a.dev/x?y=1' }), 'mail:send:a.dev/x');
    assert.equal(ledgerKey({ action: 'ping' }), 'ping:*');
  });
});

describe('decide', () => {
  it('allows a fresh task inside hours', () => {
    const decision = decide(policy, { ledger: [] }, TEN_AM, { action: 'ping' });
    assert.equal(decision.allow, true);
    assert.equal(decision.code, 'allow');
  });

  it('rejects a duplicate permanently', () => {
    const task = { action: 'mail:send', target: 'https://a.dev/x' };
    const state = record({ ledger: [] }, TEN_AM, task);
    const decision = decide(policy, state, TEN_AM + 5000, task);
    assert.equal(decision.allow, false);
    assert.equal(decision.reject, true);
    assert.equal(decision.code, 'duplicate');
  });

  it('treats the same target with different query strings as the duplicate', () => {
    const state = record({ ledger: [] }, TEN_AM, { action: 'mail:send', target: 'https://a.dev/x' });
    const decision = decide(policy, state, TEN_AM, { action: 'mail:send', target: 'https://a.dev/x?utm=1' });
    assert.equal(decision.code, 'duplicate');
  });

  it('defers outside working hours until the next opening', () => {
    const night = Date.UTC(2026, 5, 1, 22, 0, 0);
    const decision = decide(policy, { ledger: [] }, night, { action: 'ping' });
    assert.equal(decision.code, 'outside_window');
    assert.equal(decision.retryAt, night + 10 * 3600_000);
    assert.equal(decision.reject, false);
  });

  it('defers to the next day when the window already passed today', () => {
    const earlyMorning = Date.UTC(2026, 5, 1, 6, 0, 0);
    const decision = decide(policy, { ledger: [] }, earlyMorning, { action: 'ping' });
    assert.equal(decision.retryAt, earlyMorning + 2 * 3600_000);
  });

  it('enforces a per-action cap and resets at local midnight', () => {
    let state = { ledger: [] };
    const task = { action: 'mail:send', target: 'https://a.dev/1' };
    state = record(state, TEN_AM, task);
    state = record(state, TEN_AM, { action: 'mail:send', target: 'https://a.dev/2' });

    const blocked = decide(policy, state, TEN_AM + 1000, { action: 'mail:send', target: 'https://a.dev/3' });
    assert.equal(blocked.code, 'daily_cap');
    assert.equal(blocked.retryAt, nextLocalMidnight(TEN_AM, TZ));

    const tomorrow = decide(policy, state, TEN_AM + 86_400_000, { action: 'mail:send', target: 'https://a.dev/3' });
    assert.equal(tomorrow.allow, true);
  });

  it('falls back to the default cap for unnamed actions', () => {
    let state = { ledger: [] };
    for (let i = 0; i < 3; i += 1) {
      state = record(state, TEN_AM + i, { action: 'ping', target: `https://a.dev/${i}` });
    }
    assert.equal(decide(policy, state, TEN_AM + 10, { action: 'ping', target: 'https://a.dev/9' }).code, 'daily_cap');
  });

  it('honours pause', () => {
    assert.equal(decide(policy, { ledger: [], paused: true }, TEN_AM, { action: 'ping' }).code, 'paused');
  });

  it('honours the rest window', () => {
    const decision = decide(policy, { ledger: [], nextRunAt: TEN_AM + 5000 }, TEN_AM, { action: 'ping' });
    assert.equal(decision.code, 'resting');
    assert.equal(decision.retryAt, TEN_AM + 5000);
  });

  it('treats a zero cap as unlimited', () => {
    const state = { ledger: Array.from({ length: 40 }, (_, i) => ({ key: `ping:x${i}`, action: 'ping', ts: TEN_AM })) };
    assert.equal(decide({ ...policy, defaultDailyCap: 0 }, state, TEN_AM, { action: 'ping' }).allow, true);
  });

  it('does not check duplicates when the task has no target', () => {
    const state = { ledger: [{ key: 'ping:@1', action: 'ping', ts: TEN_AM }] };
    assert.equal(decide(policy, state, TEN_AM, { action: 'ping' }).allow, true);
  });

  it('merges the policy over the defaults', () => {
    const decision = decide({ workingHours: null }, { ledger: [] }, MIDNIGHT, { action: 'ping' });
    assert.equal(decision.allow, true);
    assert.equal(DEFAULT_POLICY.defaultDailyCap, 15);
  });
});

describe('record', () => {
  it('returns a new state and is idempotent per target', () => {
    const before = { ledger: [] };
    const after = record(before, TEN_AM, { action: 'ping', target: 'https://a.dev/x' });
    assert.equal(before.ledger.length, 0);
    assert.equal(after.ledger.length, 1);
    assert.equal(record(after, TEN_AM, { action: 'ping', target: 'https://a.dev/x' }).ledger.length, 1);
  });

  it('prunes entries older than keepDays', () => {
    const old = { ledger: [{ key: 'ping:a.dev/x', action: 'ping', ts: TEN_AM - 40 * 86_400_000 }] };
    const pruned = record(old, TEN_AM, { action: 'ping', target: 'https://a.dev/y' }, 30);
    assert.equal(pruned.ledger.length, 1);
    assert.equal(pruned.ledger[0].key, 'ping:a.dev/y');
  });
});

describe('time helpers', () => {
  it('finds local midnight', () => {
    assert.equal(startOfLocalDay(TEN_AM, TZ), MIDNIGHT);
    assert.equal(nextLocalMidnight(TEN_AM, TZ), MIDNIGHT + 86_400_000);
  });

  it('computes midnight across a DST day', () => {
    // 2026-10-31 is the 25-hour day in New York (DST ends 2026-11-01).
    const start = startOfLocalDay(Date.UTC(2026, 9, 31, 16, 0, 0), 'America/New_York');
    assert.equal(nextLocalMidnight(start, 'America/New_York') - start, 25 * 3600_000);
  });

  it('reports working hours', () => {
    assert.equal(withinWorkingHours(policy, TEN_AM), true);
    assert.equal(withinWorkingHours(policy, MIDNIGHT), false);
    assert.equal(withinWorkingHours({ workingHours: null }, MIDNIGHT), true);
  });

  it('randomises the rest inside the window', () => {
    assert.equal(nextRestMs({ restMinMs: 10, restMaxMs: 20 }, () => 0), 10);
    assert.equal(nextRestMs({ restMinMs: 10, restMaxMs: 20 }, () => 0.999999), 20);
    assert.equal(nextRestMs({ restMinMs: 20, restMaxMs: 10 }, () => 0), 10);
    assert.equal(restUntil(1000, { restMinMs: 500, restMaxMs: 500 }), 1500);
  });
});
