# politeness

<p>
  <a href="https://github.com/intisor/politeness/actions/workflows/test.yml"><img alt="tests" src="https://github.com/intisor/politeness/actions/workflows/test.yml/badge.svg"></a>
  <img alt="platform" src="https://img.shields.io/badge/JavaScript-ESM-f7df1e?style=flat-square&labelColor=111">
  <img alt="dependencies" src="https://img.shields.io/badge/dependencies-0-2ea44f?style=flat-square">
  <img alt="tests" src="https://img.shields.io/badge/tests-20_passing-2ea44f?style=flat-square">
  <img alt="license" src="https://img.shields.io/badge/license-MIT-blue?style=flat-square">
</p>

**A pacing policy for anything your program does on someone else's server.** Pure functions,
zero dependencies, no timers, no storage.

> Agents and editors: [`llms.txt`](llms.txt) is the machine-readable spec — verdict table,
> policy shape, and the deferral semantics that are easy to get backwards.

Rate limiters answer *"may I send another request?"*. `politeness` answers the harder
question: *"should this run now, in this order, on this target, at this hour of this person's
day?"* — and returns a reason plus a retry timestamp, so a queue can defer instead of
dropping.

```bash
npm i politeness
```

```js
import { decide, record, restUntil } from 'politeness';

let state = { ledger: [] };
const policy = {
  dailyCaps: { 'mail:send': 40 },
  workingHours: { startHour: 8, endHour: 21 }, // recipient's local time
  timeZone: 'Africa/Lagos',
  restMinMs: 20_000,
  restMaxMs: 60_000,
};

const task = { action: 'mail:send', target: 'https://inbox.example/thread/93' };

const verdict = decide(policy, state, Date.now(), task);
// { allow: true, reject: false, retryAt: null, code: 'allow', reason: 'ok' }

if (verdict.allow) {
  await send(task);
  state = record(state, Date.now(), task);
  state.nextRunAt = restUntil(Date.now(), policy);
}
```

## Verdicts

| `code` | `reject` | Meaning |
| :--- | :--- | :--- |
| `allow` | `false` | Run it. |
| `duplicate` | `true` | Already done on this target. Drop it. |
| `paused` | `false` | Operator paused the queue. |
| `resting` | `false` | Inside the post-job rest window; `retryAt` is set. |
| `outside_window` | `false` | Outside working hours; `retryAt` is the next opening. |
| `daily_cap` | `false` | Cap hit; `retryAt` is local midnight. |

`reject: true` is the only verdict you should discard permanently. Everything else is a
`retryAt` you can hand straight to `setTimeout` or a job scheduler.

## API

- `decide(policy, state, now, task)` — the verdict.
- `record(state, now, task, keepDays = 30)` — immutable append, idempotent per target, prunes.
- `restUntil(now, policy)` — `now + nextRestMs(policy)`.
- `nextRestMs(policy, rand?)` — seeded `rand` makes it deterministic in tests.
- `withinWorkingHours(policy, now)`, `startOfLocalDay(ts, tz)`, `nextLocalMidnight(ts, tz)`.
- `normalizeTarget(url)`, `ledgerKey(task)`, `taskKey(task)`.
- `DEFAULT_POLICY` — rest 90–240 s, cap 15/day, no working hours.

Policy shape:

```js
{
  restMinMs: 90_000,
  restMaxMs: 240_000,
  defaultDailyCap: 15,          // 0 = unlimited
  dailyCaps: { 'mail:send': 40 },
  workingHours: { startHour: 8, endHour: 21 } | null,
  timeZone: 'Africa/Lagos' | null,   // null = host zone
}
```

State shape:

```js
{
  ledger: [{ key: string, action: string, ts: number }],
  nextRunAt?: number,   // rest window
  paused?: boolean,
}
```

## Design notes

**The ledger is yours.** Pass it in, store it wherever. There is no hidden global, so two
queues cannot corrupt each other and a test can hand-build any history.

**Targets are canonicalised** — `https://Example.com/Page/?ref=1` and
`https://example.com/page` are the same target. Query strings do not smuggle a duplicate
past the check.

**Cap arithmetic is per local day**, resolved through `Intl`, so the reset happens at the
recipient's midnight, not the server's. A 25-hour DST day is a 25-hour cap window.

**It does not know what an HTTP request is.** No fetch, no sockets, no chrome APIs. That is
deliberate: it decides, you act. Use it for mail, webhooks, notifications, queue workers —
but the policy is about acting *gently*, not about evading a platform's limits.

## Test

```bash
npm test   # node --test, 20 assertions, no install step
```

Covers DST midnight, cap reset boundaries, duplicate canonicalisation and seeded rest
jitter.

## License

MIT © 2026 Abdulawwal Intisor

---

<sub>Built by **[INTItech.dev](https://intitech.dev)** — Intisor Abdulawwal</sub>
