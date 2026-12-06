/**
 * politeness — a pacing policy for anything your program does on someone else's server.
 *
 * Five rules, each a pure function, no timers and no storage:
 *   1. never repeat the same action on the same target
 *   2. stay inside working hours
 *   3. respect a per-action daily cap (resets at local midnight)
 *   4. rest a randomised interval between jobs
 *   5. be pausable
 *
 * The caller owns the ledger and the clock. That is what makes it testable and
 * what keeps it out of the business of actually sending anything.
 */

export const DEFAULT_POLICY = {
  /** Shortest and longest rest between two jobs, in ms. */
  restMinMs: 90_000,
  restMaxMs: 240_000,
  /** Cap for any action not named in `dailyCaps`. */
  defaultDailyCap: 15,
  /** `{ 'mail:send': 40 }` — keyed by `action`. */
  dailyCaps: {},
  /** `{ startHour: 8, endHour: 21 }` in local time, or null for always. */
  workingHours: null,
  /** Optional IANA zone for working hours and midnight; defaults to the host zone. */
  timeZone: null,
};

/** Canonical form of a target, so query strings and case cannot smuggle a duplicate past. */
export function normalizeTarget(url) {
  const parsed = new URL(url);
  const path = parsed.pathname.replace(/\/+$/, '');
  return `${parsed.hostname.toLowerCase()}${path}`.toLowerCase();
}

/** Ledger key: one action, one target. */
export function ledgerKey(task) {
  return task.target ? `${task.action}:${normalizeTarget(task.target)}` : `${task.action}:*`;
}

/** The piece of the ledger a daily cap counts against. */
export function taskKey(task) {
  return task.action;
}

function localParts(ts, timeZone) {
  const fmt = new Intl.DateTimeFormat('en-US', {
    timeZone: timeZone || undefined,
    hour: 'numeric',
    minute: 'numeric',
    second: 'numeric',
    hour12: false,
  });
  const parts = {};
  for (const part of fmt.formatToParts(new Date(ts))) parts[part.type] = part.value;
  const hour = Number(parts.hour) === 24 ? 0 : Number(parts.hour);
  return { hour, minute: Number(parts.minute), second: Number(parts.second) };
}

/** Epoch ms of local midnight for the day containing `ts`. */
export function startOfLocalDay(ts, timeZone = null) {
  const { hour, minute, second } = localParts(ts, timeZone);
  const elapsed = ((hour * 60 + minute) * 60 + second) * 1000;
  return ts - elapsed;
}

/** Epoch ms of the next local midnight. */
export function nextLocalMidnight(ts, timeZone = null) {
  const start = startOfLocalDay(ts, timeZone);
  // 23h and 25h cover DST; the day after tomorrow is always later than today's start.
  const dayLength = startOfLocalDay(start + 36 * 3600 * 1000, timeZone) - start;
  return start + dayLength;
}

/** Random rest inside the policy window. Pass a seeded `rand` to make it deterministic. */
export function nextRestMs(policy = {}, rand = Math.random) {
  const p = { ...DEFAULT_POLICY, ...policy };
  const min = Math.min(p.restMinMs, p.restMaxMs);
  const max = Math.max(p.restMinMs, p.restMaxMs);
  return Math.round(min + rand() * (max - min));
}

/** True when `now` sits inside the policy's working hours. */
export function withinWorkingHours(policy, now) {
  const wh = policy.workingHours;
  if (!wh) return true;
  const { hour } = localParts(now, policy.timeZone);
  return hour >= wh.startHour && hour < wh.endHour;
}

const ALLOW = Object.freeze({ allow: true, reject: false, retryAt: null, code: 'allow', reason: 'ok' });

function deny(code, reason, retryAt = null, reject = false) {
  return { allow: false, reject, retryAt, code, reason };
}

/**
 * Should this task run at `now`?
 *
 * @param {object} policyIn partial policy, merged over DEFAULT_POLICY
 * @param {object} state    `{ ledger?: Array<{key, action, ts}>, nextRunAt?: number, paused?: boolean }`
 * @param {number} now      epoch ms
 * @param {{action: string, target?: string}} task
 * @returns {{allow: boolean, reject: boolean, retryAt: number|null, code: string, reason: string}}
 */
export function decide(policyIn, state, now, task) {
  const policy = { ...DEFAULT_POLICY, ...policyIn };
  const ledger = state?.ledger ?? [];

  if (state?.paused) {
    return deny('paused', 'Queue is paused.', null);
  }

  if (Number.isFinite(state?.nextRunAt) && state.nextRunAt > now) {
    return deny('resting', 'Inside the rest window after the previous job.', state.nextRunAt);
  }

  if (task?.target) {
    const key = ledgerKey(task);
    if (ledger.some((entry) => entry.key === key)) {
      return deny('duplicate', 'This action was already completed on this target.', null, true);
    }
  }

  if (!withinWorkingHours(policy, now)) {
    const { hour, minute, second } = localParts(now, policy.timeZone);
    const minutesNow = hour * 60 + minute + second / 60;
    let deltaMinutes = policy.workingHours.startHour * 60 - minutesNow;
    if (deltaMinutes <= 0) deltaMinutes += 24 * 60;
    return deny(
      'outside_window',
      `Outside working hours (${policy.workingHours.startHour}:00-${policy.workingHours.endHour}:00).`,
      now + deltaMinutes * 60_000,
    );
  }

  const action = taskKey(task);
  const cap = policy.dailyCaps[action] ?? policy.defaultDailyCap;
  if (cap > 0) {
    const dayStart = startOfLocalDay(now, policy.timeZone);
    const doneToday = ledger.filter((entry) => entry.action === action && entry.ts >= dayStart).length;
    if (doneToday >= cap) {
      return deny(
        'daily_cap',
        `Daily cap reached for ${action} (${doneToday}/${cap}).`,
        nextLocalMidnight(now, policy.timeZone),
      );
    }
  }

  return { ...ALLOW };
}

/**
 * Append a completed task to a new ledger. Idempotent per target, and prunes
 * entries older than `keepDays` so the ledger cannot grow forever.
 */
export function record(state, now, task, keepDays = 30) {
  const ledger = state?.ledger ? [...state.ledger] : [];
  const entry = {
    key: task.target ? ledgerKey(task) : `${task.action}:@${now}`,
    action: taskKey(task),
    ts: now,
  };
  if (ledger.some((existing) => existing.key === entry.key)) {
    return { ...state, ledger };
  }
  ledger.push(entry);
  const cutoff = now - keepDays * 86_400_000;
  while (ledger.length && ledger[0].ts < cutoff) ledger.shift();
  return { ...state, ledger };
}

/** Set the rest window that starts after this job. */
export function restUntil(now, policy) {
  return now + nextRestMs(policy);
}

export default decide;
