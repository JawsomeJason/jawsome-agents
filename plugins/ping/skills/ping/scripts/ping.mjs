#!/usr/bin/env node
// Decides which review-ask messages to post. It never calls the chat service: the agent saves channel history as JSON,
// this script reads it with the pull request data and writes a plan of actions the agent sends verbatim.
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const defaultConfigPath = () => join(homedir(), '.config', 'jawsome', 'ping.json');
export const planPathFor = (configPath, config) => config.planFile ?? join(dirname(configPath), 'ping-plan.json');

const BOT = /\[bot\]$|^app\/|bot$/i;
const BOT_AUTHORS = ['app/dependabot', 'app/renovate'];
const isHuman = (login, author) => !!login && login !== author && !BOT.test(login);
const tsMs = (ts) => Number(ts) * 1000;
const esc = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const shortRepo = (repo) => repo.split('/').pop();
const urlRe = (url) => new RegExp(url.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '(?![\\w/-])');

// ---- format ----

export function ticketOf(pr, config) {
  if (!config.ticketRegex) return null;
  const m = new RegExp(config.ticketRegex).exec(`${pr.title} ${pr.branch ?? ''}`);
  return m ? m[0] : null;
}

const label = (pr, multiRepo) => `<${pr.url}|${multiRepo ? shortRepo(pr.repo) : ''}#${pr.number}>`;

// A commit-style title reads as a sentence: no `type(scope):` prefix, no ticket key (it is linked after), capitalized.
export function plainTitle(title, key) {
  let t = title.replace(/^[a-z]+(\([^)]*\))?!?:\s*/, '');
  if (key) t = t.split(key).join('').replace(/^[\s\[\]:;,-]+|[\s\[\]:;,-]+$/g, '');
  return t.charAt(0).toUpperCase() + t.slice(1);
}

export function prLine(pr, config, multiRepo) {
  const key = ticketOf(pr, config);
  let line = `${label(pr, multiRepo)}: ${esc(plainTitle(pr.title, key))}`;
  if (key) {
    const link = config.ticketBaseUrl ? `<${config.ticketBaseUrl}${key}|${key}>` : key;
    line += ` (${link})`;
  }
  return line;
}

const parentIn = (pr, prs) => prs.find((p) => p !== pr && p.repo === pr.repo && p.branch === pr.baseBranch);

function rootOf(pr, prs) {
  const seen = new Set();
  let root = pr;
  while (!seen.has(root) && parentIn(root, prs)) {
    seen.add(root);
    root = parentIn(root, prs);
  }
  return root;
}

// Pull requests whose base branch is another pull request in the batch form a stack, ordered base-first.
export function groupStacks(prs) {
  const parentOf = (pr) => parentIn(pr, prs);
  const depth = (pr) => (parentOf(pr) ? 1 + depth(parentOf(pr)) : 0);
  const stacked = new Set(prs.filter((p) => parentOf(p) || prs.some((c) => parentOf(c) === p)));
  const stack = prs.filter((p) => stacked.has(p)).sort((a, b) => depth(a) - depth(b));
  return { singles: prs.filter((p) => !stacked.has(p)), stack };
}

export const STACK_HEADER = 'Stack, review in this order:';

export function topLevelText(prs, config) {
  const multiRepo = new Set(prs.map((p) => p.repo)).size > 1;
  const line = (p) => prLine(p, config, multiRepo);
  const { singles, stack } = groupStacks(prs);
  if (prs.length === 1) return line(prs[0]);
  const blocks = [];
  if (singles.length) blocks.push(singles.map((p) => `- ${line(p)}`).join('\n'));
  if (stack.length) blocks.push([STACK_HEADER, ...stack.map((p) => `- ${line(p)}`)].join('\n'));
  return blocks.join('\n\n');
}

const orList = (slackIds) => new Intl.ListFormat('en-US', { type: 'disjunction' }).format(slackIds.map((id) => `<@${id}>`));

export function smeLine(slackIds, items) {
  return `${orList(slackIds)}, ${new Intl.ListFormat('en-US').format(items)} ${items.length === 1 ? 'needs' : 'need'} SME`;
}

const CURSOR = /^cursor(\[bot\])?$/i;
export const cursorApproved = (pr) => {
  const lastCommit = Math.max(0, ...(pr.commits ?? []).map((c) => Date.parse(c.date)));
  return (pr.latestReviews ?? []).some((r) => r.bot && CURSOR.test(r.author ?? '') && r.state === 'APPROVED' && Date.parse(r.submittedAt) >= lastCommit);
};

export const NO_ASK = 'no code owners; Cursor approved';

// A CODEOWNERS pattern as a regex over a repo path: a leading slash anchors it, a slash-less pattern matches at any depth, a trailing slash is a folder.
const ownerRe = (pat) => {
  const dir = pat.endsWith('/');
  const body = pat.replace(/^\//, '').replace(/\/$/, '');
  const rx = body.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*\*/g, '\0').replace(/\*/g, '[^/]*').replace(/\?/g, '[^/]').replace(/\0/g, '.*');
  return new RegExp(`${pat.startsWith('/') || body.includes('/') ? '^' : '(^|/)'}${rx}${dir ? '/' : body.endsWith('*') ? '$' : '(/|$)'}`);
};

// For each file the last matching line decides, as on the code host.
export function ownerTeams(codeOwners, files) {
  const rules = codeOwners
    .split('\n')
    .map((l) => l.replace(/#.*/, '').trim().split(/\s+/))
    .filter((t) => t[0])
    .map(([pat, ...who]) => ({ re: ownerRe(pat), teams: who.filter((w) => w.includes('/')).map((w) => w.split('/')[1].toLowerCase()) }));
  const out = new Set();
  for (const f of files) for (const t of rules.findLast((r) => r.re.test(f))?.teams ?? []) out.add(t);
  return [...out];
}

export function ownerGaps(pr, { requireCodeOwner, codeOwners, members }) {
  // Only CLEAN rules out a missing owner review: BEHIND, UNSTABLE and UNKNOWN come and go and must not drop the ask.
  if (!requireCodeOwner || pr.mergeStateStatus === 'CLEAN') return [];
  const approvers = (pr.latestReviews ?? []).filter((r) => !r.bot && r.state === 'APPROVED' && isHuman(r.author, pr.author)).map((r) => r.author.toLowerCase());
  return ownerTeams(codeOwners, pr.files ?? []).filter((t) => !(members[t] ?? []).some((m) => approvers.includes(m.toLowerCase())));
}

export function reviewGroup(pr, layout) {
  const pending = pr.reviewRequests ?? [];
  if (!pending.length && !pr.ownerGaps?.length && cursorApproved(pr)) return { skip: NO_ASK };
  const slugs = new Set([...pending.filter((r) => r.slug).map((r) => r.slug), ...(pr.ownerGaps ?? [])].map((s) => s.toLowerCase()));
  const needed = layout.groups.findLastIndex((g) => slugs.has(g.team.split('/')[1].toLowerCase()));
  return { gi: needed < 0 ? 0 : needed };
}

export function askText(prs, config, group) {
  const text = topLevelText(prs, config);
  if (!group?.subteam) return text;
  return `${text}${prs.length === 1 ? ' ' : '\n'}Needs <!subteam^${group.subteam}>`;
}

// Slack ids of the pending review requests that the config maps to people (users by login, teams by slug).
export function pendingSlackIds(pr, config) {
  const ids = (pr.reviewRequests ?? []).map((r) => config.reviewers?.[r.login ?? r.slug]).filter(Boolean);
  return [...new Set(ids)].sort();
}

// ---- thread lookup ----

// The thread root of the configured user's earlier message that links the pull request, or null.
export function findThread(history, config, pr) {
  const re = urlRe(pr.url);
  const hit = history
    .flatMap((m) => [m, ...(m.replies ?? []).map((r) => ({ ...r, thread_ts: r.thread_ts ?? m.ts }))])
    .filter((m) => m.user === config.user && re.test(m.text ?? ''))
    .sort((a, b) => tsMs(a.ts) - tsMs(b.ts))[0];
  if (!hit) return null;
  const root = history.find((m) => m.ts === (hit.thread_ts ?? hit.ts));
  const replies = (root?.replies ?? []).filter((r) => r.ts !== root.ts);
  return { ts: hit.thread_ts ?? hit.ts, messages: root ? [root, ...replies] : [hit] };
}

// ---- decision ----

const date = (s) => Date.parse(s);

export function decide(pr, thread, config, now = new Date()) {
  if (pr.state !== 'OPEN') return { skip: pr.state === 'MERGED' ? 'merged' : 'closed' };
  if (pr.isDraft) return { skip: 'draft' };
  const reviews = (pr.reviews ?? []).filter((r) => !r.bot && isHuman(r.author, pr.author));
  const current = (pr.latestReviews ?? []).filter((r) => !r.bot && isHuman(r.author, pr.author));
  const approved = pr.reviewDecision === 'APPROVED' || (pr.reviewDecision == null && current.some((r) => r.state === 'APPROVED'));
  if (approved && !pr.ownerGaps?.length) return { skip: 'already approved' };
  if (pr.conflicting) return { skip: 'merge conflicts' };
  if ((pr.checks ?? []).some((c) => c.bucket === 'fail')) return { skip: 'required checks failing' };
  if ((pr.threads ?? []).some((t) => !t.resolved && t.bot)) return { skip: 'unresolved bot review thread' };
  if (!thread) {
    const since = Date.parse(config.readySince ?? '');
    return since && Date.parse(pr.readyAt) < since ? { owner: `ready before ${config.readySince} and never asked` } : { post: true };
  }

  const lastUser = Math.max(...thread.messages.filter((m) => m.user === config.user).map((m) => tsMs(m.ts)));
  const lastReview = Math.max(0, ...reviews.map((r) => date(r.submittedAt)));
  const base = Math.max(lastUser, lastReview);
  const lastCommit = Math.max(0, ...(pr.commits ?? []).map((c) => date(c.date)));
  const reasons = [];

  const dismissed = reviews.filter((r) => r.state === 'DISMISSED' && lastCommit > date(r.submittedAt));
  if (dismissed.length && lastCommit > base) reasons.push({ code: 'dismissed', who: dismissed.map((r) => r.author) });

  const feedback = reviews.filter((r) => r.state === 'COMMENTED' || r.state === 'CHANGES_REQUESTED');
  const lastFeedback = Math.max(0, ...feedback.map((r) => date(r.submittedAt)));
  const threadsDone = (pr.threads ?? []).every((t) => t.resolved || t.lastAuthor === pr.author);
  if (feedback.length && lastCommit > lastFeedback && lastCommit > base && threadsDone) {
    reasons.push({ code: 'addressed', who: feedback.map((r) => r.author) });
  }

  const last = [...thread.messages].sort((a, b) => tsMs(a.ts) - tsMs(b.ts)).at(-1);
  if (last.user !== config.user && /\?/.test(last.text ?? '') && tsMs(last.ts) > base) {
    return { needsReply: last, changed: reasons.map((r) => r.code) };
  }
  if (reasons.length) return { reping: reasons };
  return nudgeState(pr, thread, reviews, config, now.getTime()) ?? { skip: 'nothing changed since the last ping or review' };
}

const andList = (ids) => new Intl.ListFormat('en-US').format(ids.map((id) => `<@${id}>`));

// Fixed wording per reason; only the reviewers whose reviews it concerns are tagged.
export function repingText(pr, reasons, config, multiRepo) {
  const link = label(pr, multiRepo);
  return reasons
    .map((r) => {
      const ids = [...new Set(r.who.map((l) => config.reviewers?.[l]).filter(Boolean))].sort();
      const tag = ids.length ? `${andList(ids)}, ` : '';
      return r.code === 'dismissed' ? `${tag}${link} needs re-approval: new commits since your review` : `${tag}${link}: feedback addressed, ready for another look`;
    })
    .join('\n');
}

// ---- time ----

const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

export function localParts(now, timeZone = 'UTC') {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone, weekday: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(now).map((x) => [x.type, x.value]));
  return { day: p.weekday, minutes: Number(p.hour) * 60 + Number(p.minute), date: `${p.year}-${p.month}-${p.day}` };
}

const toMin = (hhmm) => Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3, 5));

// A reason string when `now` falls outside the configured working hours, else null.
export function offHours(now, config) {
  const h = config.hours;
  if (!h) return null;
  const t = localParts(now, config.timezone);
  if (h.weekdays.includes(t.day) && t.minutes >= toMin(h.start) && t.minutes < toMin(h.end)) return null;
  return `outside working hours (${h.start}-${h.end} ${h.weekdays.join(', ')} ${config.timezone ?? 'UTC'})`;
}

const inHours = (p, h) => h.weekdays.includes(p.day) && p.minutes >= toMin(h.start) && p.minutes < toMin(h.end);

export function openingAtOrAfter(t, config) {
  const h = config.hours;
  if (!h) return t;
  for (let i = 0; i < 400; i++) {
    const p = localParts(new Date(t), config.timezone);
    if (inHours(p, h)) return t;
    const open = toMin(h.start);
    const step = h.weekdays.includes(p.day) && p.minutes < open ? open - p.minutes : 1440 - p.minutes;
    t += Math.max(step, 1) * 60000;
  }
  throw new Error('no working hours in the next 400 steps; check "hours"');
}

export function addWorkingMs(from, ms, config) {
  const h = config.hours;
  if (!h) return from + ms;
  let t = openingAtOrAfter(from, config);
  for (let left = ms, i = 0; i < 400; i++) {
    const today = (toMin(h.end) - localParts(new Date(t), config.timezone).minutes) * 60000;
    if (left <= today) return t + left;
    left -= today;
    t = openingAtOrAfter(t + today, config);
  }
  throw new Error('working time did not add up; check "hours"');
}

export const NUDGE_AFTER_MS = 4 * 3600000;
export const NUDGE_AT = '16:00';
export const NUDGE_PHRASE = 'is still waiting for a review';

export function nudgeSlot(due, config) {
  const p = localParts(new Date(due), config.timezone);
  const at = toMin(NUDGE_AT);
  return p.minutes <= at ? due + (at - p.minutes) * 60000 : openingAtOrAfter(due + (1440 - p.minutes) * 60000, config);
}

export const isNudge = (m) => (m.text ?? '').includes(NUDGE_PHRASE);

export function nudgeText(pr, config, multiRepo) {
  const ids = pendingSlackIds(pr, config);
  return `${ids.length ? `${andList(ids)}, ` : ''}${label(pr, multiRepo)} ${NUDGE_PHRASE}`;
}

const reacted = (m, user) => (m.reactions ?? []).some((r) => (r.users ? r.users.some((u) => u !== user) : r.count > 0));

export function nudgeState(pr, thread, reviews, config, now) {
  const mine = thread.messages.filter((m) => m.user === config.user && urlRe(pr.url).test(m.text ?? ''));
  const asks = mine.filter((m) => !isNudge(m));
  if (!asks.length) return null;
  const lastAsk = Math.max(...asks.map((m) => tsMs(m.ts)));
  const nudges = mine.filter((m) => isNudge(m) && tsMs(m.ts) > lastAsk);
  const since = nudges.length ? Math.max(...nudges.map((m) => tsMs(m.ts))) : lastAsk;
  const answered = thread.messages.some((m) => (m.user !== config.user && tsMs(m.ts) > lastAsk) || (tsMs(m.ts) >= lastAsk && reacted(m, config.user)));
  if (answered || reviews.some((r) => date(r.submittedAt) > lastAsk)) return null;
  const due = addWorkingMs(since, NUDGE_AFTER_MS, config);
  if (nudges.length) return now >= due ? { owner: 'asked and nudged, no reaction, reply or review' } : { skip: 'nudged, waiting for a reaction' };
  return now >= nudgeSlot(due, config) ? { nudge: true } : { skip: 'asked, waiting for a reaction' };
}

// ---- plan ----

const ref = (pr) => `${pr.repo}#${pr.number}`;

// Pull requests above and below `pr` in its stack, within the batch.
const stackOf = (pr, prs) => {
  const up = (p) => parentIn(p, prs);
  const out = [];
  for (let p = up(pr); p && !out.includes(p); p = up(p)) out.push(p);
  const down = (p) => prs.filter((c) => c !== p && up(c) === p && !out.includes(c)).forEach((c) => (out.push(c), down(c)));
  down(pr);
  return out;
};

const parentUrl = (pr) => pr.url.replace(/\/pull\/\d+/, `/pull/${pr.parent}`);

// The thread a new ask belongs in: where a pull request in its stack is already linked, or null for a new top-level post.
export function relatedThread(pr, prs, history, config) {
  const stack = stackOf(pr, prs);
  const relatives = [pr, ...stack].flatMap((p) => (p.parent ? [{ url: parentUrl(p) }] : [])).concat(stack);
  for (const r of relatives) {
    const t = findThread(history, config, r);
    if (t) return t.ts;
  }
  return null;
}

// The channel a pull request's ask goes to: its repo's entry in `channels`, else the default `channel`.
export const channelOf = (pr, config) => config.channels?.[pr.repo] ?? config.channel;

// History is an object keyed by channel id. A plain array is the default channel's history, kept for older callers.
const historyOf = (history, channel, config) => (Array.isArray(history) ? (channel === config.channel ? history : []) : history[channel] ?? []);

// A stack never spans channels: its pull requests share a repo, and a repo maps to one channel.
export function buildPlan({ prs: allPrs, history: allHistory, config, now = new Date(), dryRun = false }) {
  const actions = [];
  const add = (a) => {
    const id = `a${actions.length + 1}`;
    actions.push({ id, ...a });
    return id;
  };
  for (const channel of new Set(allPrs.map((p) => channelOf(p, config)))) {
    const prs = allPrs.filter((p) => channelOf(p, config) === channel);
    planChannel({ prs, history: historyOf(allHistory, channel, config), config, channel, add, now });
  }
  const hold = offHours(now, config);
  const final = hold
    ? actions.map((a) => (a.kind === 'send' ? { id: a.id, kind: 'hold', pr: a.pr, channel_id: a.args.channel_id, reason: hold, message: a.args.message } : a.kind === 'needs-reply' ? { ...a, kind: 'hold', reason: hold } : a))
    : actions;
  const plan = { generatedAt: now.toISOString(), dryRun, actions: final };
  selfCheck(plan, allPrs);
  return plan;
}

function groupPosts(prs, layout, posting) {
  const res = new Map(posting.map((pr) => [pr, reviewGroup(pr, layout)]));
  const lastNeeded = new Map();
  for (const [pr, r] of res) if (!r.skip) lastNeeded.set(rootOf(pr, prs), Math.max(lastNeeded.get(rootOf(pr, prs)) ?? 0, r.gi));
  for (const [pr, r] of res) if (!r.skip) r.gi = lastNeeded.get(rootOf(pr, prs));
  return res;
}

function planChannel({ prs, history, config, channel, add, now }) {
  const base = { channel_id: channel, reply_broadcast: false, unfurl_app_links: false };
  const multi = new Set(prs.map((p) => p.repo)).size > 1;
  const layout = config.layouts?.[channel];
  const fresh = new Map();
  const seen = new Map(
    prs.map((pr) => {
      const thread = findThread(history, config, pr);
      const d = decide(pr, thread, config, now);
      const parentOut = d.post && pr.parent && !prs.some((p) => p.repo === pr.repo && p.number === pr.parent) && !findThread(history, config, { url: parentUrl(pr) });
      return [pr, { thread, d, parentOut }];
    }),
  );
  const groups = layout ? groupPosts(prs, layout, prs.filter((pr) => seen.get(pr).d.post && !seen.get(pr).parentOut)) : new Map();
  for (const pr of prs) {
    const { thread, d, parentOut } = seen.get(pr);
    if (parentOut) add({ kind: 'skip', pr: ref(pr), reason: `parent #${pr.parent} not pinged` });
    else if (d.skip) add({ kind: 'skip', pr: ref(pr), reason: d.skip });
    else if (d.owner) add({ kind: 'needs-owner', pr: ref(pr), channel_id: channel, ...(thread ? { thread_ts: thread.ts } : {}), reason: d.owner });
    else if (d.nudge) add({ kind: 'send', pr: ref(pr), args: { ...base, thread_ts: thread.ts, message: nudgeText(pr, config, multi) } });
    else if (d.post) {
      let gi = -1;
      if (layout) {
        const grp = groups.get(pr);
        if (grp.skip) {
          add({ kind: 'skip', pr: ref(pr), reason: grp.skip });
          continue;
        }
        gi = grp.gi;
      }
      const ts = relatedThread(pr, prs, history, config);
      const key = `${ts ?? ''}|${gi}`;
      fresh.set(key, { thread: ts, gi, group: layout?.groups[gi], prs: [...(fresh.get(key)?.prs ?? []), pr] });
    }
    else if (d.needsReply) {
      add({ kind: 'needs-reply', pr: ref(pr), channel_id: channel, thread_ts: thread.ts, question: { user: d.needsReply.user, ts: d.needsReply.ts, text: d.needsReply.text }, changed: d.changed });
    } else {
      add({ kind: 'send', pr: ref(pr), args: { ...base, thread_ts: thread.ts, message: repingText(pr, d.reping, config, multi) } });
    }
  }
  const addSmeFollowUps = (group, thread, topId) => {
    const freshMulti = new Set(group.map((p) => p.repo)).size > 1;
    const groups = new Map();
    for (const pr of group) {
      const ids = pendingSlackIds(pr, config);
      if (ids.length) groups.set(ids.join(','), [...(groups.get(ids.join(',')) ?? []), pr]);
    }
    for (const [key, sme] of groups) {
      const args = { ...base, message: smeLine(key.split(','), sme.map((p) => label(p, freshMulti))) };
      // A new top-level post has no timestamp until it is sent, so the agent supplies thread_ts from action topId.
      add(thread ? { kind: 'send', pr: sme.map(ref), args: { ...args, thread_ts: thread } } : { kind: 'send', pr: sme.map(ref), threadTsFrom: topId, args });
    }
  };
  // Unrelated asks in one thread get missed, so only a related follow-up joins a thread; the rest share one new post.
  for (const { thread, group: layoutGroup, prs: group } of [...fresh.values()].sort((a, b) => a.gi - b.gi)) {
    const topId = add({ kind: 'send', pr: group.map(ref), args: { ...base, ...(thread ? { thread_ts: thread } : {}), message: askText(group, config, layoutGroup) } });
    if (!layout) addSmeFollowUps(group, thread, topId);
  }
}

// Every pull request reference must be a link, and no text may carry a client signature.
export function selfCheck(plan, prs) {
  for (const a of plan.actions) {
    const text = a.args?.message ?? a.message;
    if (text === undefined) continue;
    if (/Sent using/i.test(text)) throw new Error(`${a.id}: text contains "Sent using"`);
    let bare = text;
    for (const p of prs) bare = bare.split(esc(p.title)).join('');
    bare = bare.replace(/<[^>]*>/g, '');
    if (/#\d+/.test(bare)) throw new Error(`${a.id}: a pull request reference is not a link: ${text}`);
    for (const r of [a.pr].flat()) {
      const pr = prs.find((p) => ref(p) === r);
      if (pr && !text.includes(`<${pr.url}|`)) throw new Error(`${a.id}: ${r} is not linked in the text`);
    }
  }
}

export function preview(plan) {
  return plan.actions
    .map((a) => {
      if (a.kind === 'skip') return `skip  ${a.pr}: ${a.reason}`;
      if (a.kind === 'needs-owner') return `needs-owner  ${a.pr}: ${a.reason}`;
      if (a.kind === 'hold') return `hold  ${[a.pr].flat().join(', ')}: ${a.reason}`;
      if (a.kind === 'needs-reply') return `needs-reply  ${a.channel_id} ${a.pr}: thread ${a.thread_ts}, "${a.question.text}"`;
      const where = a.args.thread_ts ? `thread ${a.args.thread_ts}` : a.threadTsFrom ? `thread of ${a.threadTsFrom}` : 'top-level';
      return `send  ${a.args.channel_id} ${where}\n${a.args.message.replace(/^/gm, '      ')}`;
    })
    .join('\n');
}

// ---- gh (the only impure part) ----

// gh prints a "gh event listen" hint on stderr when it detects an agent session, and its own variables do not switch that off.
const AGENT_ENV = ['AI_AGENT', 'CLAUDECODE', 'CODEX_CI', 'CODEX_SANDBOX', 'OPENCODE', 'ANTIGRAVITY_AGENT', 'AUGMENT_AGENT', 'CURSOR_AGENT'];

function quietEnv() {
  const env = { ...process.env, GH_NO_UPDATE_NOTIFIER: '1', GH_NO_EXTENSION_UPDATE_NOTIFIER: '1', GH_PROMPT_DISABLED: '1', GH_SPINNER_DISABLED: '1' };
  for (const k of AGENT_ENV) delete env[k];
  return env;
}

export function ghClient() {
  const client = { calls: 0 };
  const run = (args) => {
    client.calls++;
    return execFileSync('gh', args, { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, env: quietEnv(), stdio: ['ignore', 'pipe', 'pipe'] });
  };
  client.graphql = (query, vars = {}) => JSON.parse(run(['api', 'graphql', '-f', `query=${query}`, ...Object.entries(vars).flatMap(([k, v]) => ['-f', `${k}=${v}`])])).data;
  client.rest = (path) => JSON.parse(run(['api', path]));
  client.lines = (path, jq) => run(['api', path, '--paginate', '--jq', jq]).split('\n').filter(Boolean);
  return client;
}

const J = JSON.stringify;
const nodes = (conn) => conn?.nodes ?? [];

const PR_FIELDS = `id number title url isDraft state headRefName baseRefName mergeable mergeStateStatus
  repository{nameWithOwner defaultBranchRef{name}} author{login}
  reviewRequests(first:50){nodes{requestedReviewer{__typename ... on User{login} ... on Team{slug}}}}
  reviews(last:100){nodes{author{__typename login} state submittedAt}}
  latestReviews(first:100){nodes{author{__typename login} state submittedAt}}
  reviewThreads(first:100){nodes{isResolved opener:comments(first:1){nodes{author{__typename}}} comments(last:1){nodes{author{login}}}}}
  commits(last:100){nodes{commit{committedDate}}}
  createdAt reviewDecision
  files(first:100){nodes{path}}
  readied:timelineItems(last:1,itemTypes:[READY_FOR_REVIEW_EVENT]){nodes{... on ReadyForReviewEvent{createdAt}}}`;

const SEARCH = `query($q:String!,$after:String){search(query:$q,type:ISSUE,first:100,after:$after){pageInfo{hasNextPage endCursor} nodes{... on PullRequest{${PR_FIELDS}}}}}`;

// One search per author: GitHub search returns nothing for a parenthesised `author:a OR author:b` group.
function searchOpen(repos, client, config) {
  const found = new Map();
  for (const author of ['@me', ...(config.botAuthors ?? BOT_AUTHORS)]) {
    const q = `is:pr is:open draft:false author:${author} ${repos.map((r) => `repo:${r}`).join(' ')}`;
    for (let after; ; ) {
      const { search } = client.graphql(SEARCH, after ? { q, after } : { q });
      for (const n of search.nodes.filter((n) => n?.number)) found.set(`${n.repository.nameWithOwner}#${n.number}`, n);
      if (!search.pageInfo.hasNextPage) break;
      after = search.pageInfo.endCursor;
    }
  }
  return [...found.values()];
}

function fetchRefs(refs, client) {
  const body = refs.map((r, i) => `r${i}:repository(owner:${J(r.repo.split('/')[0])},name:${J(r.repo.split('/')[1])}){pullRequest(number:${r.number}){${PR_FIELDS}}}`).join(' ');
  const data = client.graphql(`query{${body}}`);
  return refs.map((r, i) => {
    const pr = data[`r${i}`]?.pullRequest;
    if (!pr) throw new Error(`pull request ${r.repo}#${r.number} not found`);
    return pr;
  });
}

function toPr(n, repos) {
  const bots = new Set([...nodes(n.reviews), ...nodes(n.latestReviews)].filter((r) => r.author?.__typename === 'Bot').map((r) => r.author.login));
  const review = (x) => ({ author: x.author?.login, bot: bots.has(x.author?.login), state: x.state, submittedAt: x.submittedAt });
  return {
    repo: repos.find((r) => r.toLowerCase() === n.repository.nameWithOwner.toLowerCase()) ?? n.repository.nameWithOwner,
    number: n.number,
    title: n.title,
    url: n.url,
    branch: n.headRefName,
    baseBranch: n.baseRefName,
    parent: null,
    conflicting: n.mergeStateStatus === 'DIRTY' || n.mergeable === 'CONFLICTING',
    checks: [],
    isDraft: n.isDraft,
    state: n.state,
    author: n.author?.login,
    reviewDecision: n.reviewDecision ?? null,
    mergeStateStatus: n.mergeStateStatus,
    files: nodes(n.files).map((f) => f.path),
    readyAt: nodes(n.readied)[0]?.createdAt ?? n.createdAt ?? null,
    reviewRequests: nodes(n.reviewRequests).map((q) => ({ login: q.requestedReviewer?.login, slug: q.requestedReviewer?.slug })),
    reviews: nodes(n.reviews).map(review),
    latestReviews: nodes(n.latestReviews).map(review),
    commits: nodes(n.commits).map((c) => ({ date: c.commit.committedDate })),
    threads: nodes(n.reviewThreads).map((t) => ({ resolved: t.isResolved, lastAuthor: t.comments.nodes[0]?.author?.login, bot: t.opener?.nodes[0]?.author?.__typename === 'Bot' })),
  };
}

function aliased(client, ids, body) {
  const out = [];
  for (let i = 0; i < ids.length; i += 100) {
    const part = ids.slice(i, i + 100);
    const data = client.graphql(`query{${part.map((id, k) => `a${k}:node(id:${J(id)}){... on PullRequest{${body(i + k)}}}`).join(' ')}}`);
    out.push(...part.map((_, k) => data[`a${k}`]));
  }
  return out;
}

function drain(client, items, body, read) {
  let todo = items.map((item) => ({ item, after: null }));
  while (todo.length) {
    const res = aliased(client, todo.map((t) => t.item.n.id), (k) => body(todo[k]));
    todo = todo.filter((t, k) => {
      const page = read(t.item, res[k]);
      t.after = page?.hasNextPage ? page.endCursor : null;
      return t.after;
    });
  }
}

const bucketOf = (c) => {
  if (c.__typename === 'StatusContext') return { SUCCESS: 'pass', ERROR: 'fail', FAILURE: 'fail' }[c.state] ?? 'pending';
  if (c.status !== 'COMPLETED') return 'pending';
  return { SUCCESS: 'pass', NEUTRAL: 'skipping', SKIPPED: 'skipping', CANCELLED: 'cancel' }[c.conclusion] ?? 'fail';
};

function fillChecks(items, client) {
  const field = (id, after) => {
    const req = `isRequired(pullRequestId:${J(id)})`;
    return `commits(last:1){nodes{commit{statusCheckRollup{contexts(first:100${after ? `,after:${J(after)}` : ''}){pageInfo{hasNextPage endCursor} nodes{__typename ... on CheckRun{name status conclusion ${req}} ... on StatusContext{context state ${req}}}}}}}}`;
  };
  const contextsOf = (node) => node?.commits.nodes[0]?.commit.statusCheckRollup?.contexts;
  drain(client, items.filter((i) => i.pr.state === 'OPEN'), (t) => field(t.item.n.id, t.after), (item, node) => {
    const contexts = contextsOf(node);
    item.pr.checks.push(...nodes(contexts).filter((c) => c.isRequired).map((c) => ({ name: c.name ?? c.context, bucket: bucketOf(c) })));
    return contexts?.pageInfo;
  });
}

function fillParents(items, client) {
  const prs = items.map((i) => i.pr);
  const outside = new Map();
  for (const { n, pr } of items) {
    const parent = parentIn(pr, prs);
    if (parent) pr.parent = parent.number;
    else if (pr.baseBranch !== n.repository.defaultBranchRef?.name) outside.set(`${pr.repo}\0${pr.baseBranch}`, { repo: pr.repo, base: pr.baseBranch });
  }
  if (!outside.size) return;
  const asks = [...outside.entries()];
  const body = asks.map(([, a], i) => `p${i}:repository(owner:${J(a.repo.split('/')[0])},name:${J(a.repo.split('/')[1])}){pullRequests(headRefName:${J(a.base)},states:OPEN,first:1){nodes{number}}}`).join(' ');
  const data = client.graphql(`query{${body}}`);
  asks.forEach(([key], i) => {
    const found = data[`p${i}`]?.pullRequests.nodes[0];
    for (const { pr } of items) if (found && `${pr.repo}\0${pr.baseBranch}` === key) pr.parent = found.number;
  });
}

function fillOwners(items, client) {
  const per = new Map();
  const teams = new Map();
  const tryRead = (f) => { try { return f(); } catch { return null; } };
  for (const { pr } of items) {
    if (pr.state !== 'OPEN' || pr.mergeStateStatus === 'CLEAN') continue;
    const key = `${pr.repo}\0${pr.baseBranch}`;
    if (!per.has(key)) {
      const rules = tryRead(() => client.rest(`repos/${pr.repo}/rules/branches/${pr.baseBranch}`)) ?? [];
      const requireCodeOwner = rules.some((r) => r.type === 'pull_request' && r.parameters?.require_code_owner_review);
      const text = requireCodeOwner ? ['.github/CODEOWNERS', 'CODEOWNERS', 'docs/CODEOWNERS'].map((p) => tryRead(() => Buffer.from(client.rest(`repos/${pr.repo}/contents/${p}?ref=${pr.baseBranch}`).content, 'base64').toString('utf8'))).find(Boolean) : null;
      per.set(key, text ? { requireCodeOwner, codeOwners: text } : null);
    }
    const repoRule = per.get(key);
    if (!repoRule) continue;
    const org = pr.repo.split('/')[0];
    const members = {};
    for (const t of ownerTeams(repoRule.codeOwners, pr.files)) {
      const id = `${org}/${t}`;
      if (!teams.has(id)) teams.set(id, tryRead(() => client.lines(`orgs/${org}/teams/${t}/members`, '.[].login')));
      if (teams.get(id)) members[t] = teams.get(id);
    }
    const known = ownerTeams(repoRule.codeOwners, pr.files).every((t) => members[t]);
    if (known) pr.ownerGaps = ownerGaps(pr, { ...repoRule, members });
  }
}

export function fetchPrs({ repos, refs, config, client = ghClient() }) {
  const found = refs ? fetchRefs(refs, client) : searchOpen(repos, client, config);
  const items = found.map((n) => ({ n, pr: toPr(n, config.repos) }));
  fillChecks(items, client);
  fillOwners(items, client);
  fillParents(items, client);
  return items.map((i) => i.pr);
}

// "repo#12", "org/repo#12" or a pull request URL, resolved against the configured repos.
export function parseRef(text, repos) {
  const url = /github\.com\/([^/]+\/[^/]+)\/pull\/(\d+)/.exec(text);
  if (url) return { repo: url[1], number: Number(url[2]) };
  const m = /^(.*)#(\d+)$/.exec(text);
  const repo = repos.find((r) => r === m?.[1] || shortRepo(r) === m?.[1]);
  if (!m || !repo) throw new Error(`cannot resolve "${text}" against the configured repos`);
  return { repo, number: Number(m[2]) };
}

// ---- cli ----

function main(argv) {
  const opt = { pr: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--dry-run') opt.dryRun = true;
    else if (a === '--help') opt.help = true;
    else if (a === '--pr') opt.pr.push(argv[++i]);
    else if (a.startsWith('--')) opt[a.slice(2)] = argv[++i];
    else throw new Error(`unexpected argument ${a}`);
  }
  if (opt.help) return console.log('usage: ping.mjs --history history.json (a JSON array, or an object keyed by channel id) [--config ping.json] [--pr ref]... [--pr-data prs.json] [--out plan.json] [--dry-run]');
  const configPath = opt.config ?? process.env.PING_CONFIG ?? defaultConfigPath();
  const config = JSON.parse(readFileSync(configPath, 'utf8'));
  for (const k of ['channel', 'user', 'repos']) if (!config[k]) throw new Error(`config is missing "${k}"`);
  if (!Array.isArray(config.repos) || !config.repos.length) throw new Error('config "repos" needs at least one org/repo');
  for (const [ch, l] of Object.entries(config.layouts ?? {})) {
    const ok = (g) => /^[^/]+\/[^/]+$/.test(g.team) && (g.subteam === undefined || /^S[A-Z0-9]+$/.test(g.subteam)) && g.mention === undefined && g.ask === undefined;
    if (!Array.isArray(l.groups) || !l.groups.length || !l.groups.every(ok)) throw new Error(`layouts.${ch} needs "groups", each with a "team" as org/slug and a "subteam" chat user group id if set; "mention" and "ask" are gone, so replace them with "subteam"`);
  }
  const history = opt.history ? JSON.parse(readFileSync(opt.history, 'utf8')) : (() => { throw new Error('--history is required'); })();
  const client = ghClient();
  const prs = opt['pr-data'] ? JSON.parse(readFileSync(opt['pr-data'], 'utf8')) : fetchPrs({ repos: config.repos, refs: opt.pr.length ? opt.pr.map((p) => parseRef(p, config.repos)) : undefined, config, client });
  const plan = buildPlan({ prs, history, config, now: opt.now ? new Date(opt.now) : new Date(), dryRun: !!opt.dryRun });
  const out = opt.out ?? planPathFor(configPath, config);
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, JSON.stringify(plan, null, 2) + '\n');
  console.log(preview(plan));
  console.log(`\nplan: ${out}${plan.dryRun ? ' (dry run: nothing may be sent)' : ''}`);
  if (client.calls) console.error(`ping: ${prs.length} pull requests read in ${client.calls} gh calls`);
}

// The installed copy is reached through a symlink, so compare real paths.
if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  try {
    main(process.argv.slice(2));
  } catch (e) {
    console.error(`ping: ${e.message}`);
    process.exit(1);
  }
}
