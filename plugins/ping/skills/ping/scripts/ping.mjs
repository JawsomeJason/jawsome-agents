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

// Pull requests whose base branch is another pull request in the batch form a stack, ordered base-first.
export function groupStacks(prs) {
  const parentOf = (pr) => prs.find((p) => p !== pr && p.repo === pr.repo && p.branch === pr.baseBranch);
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

// CODEOWNERS: the last line whose pattern matches a path decides its owners, and a line with no owner clears them.
const globRe = (pat) => {
  const dirOnly = pat.endsWith('/');
  const body = pat.replace(/^\//, '').replace(/\/$/, '');
  const anchored = pat.startsWith('/') || body.includes('/');
  const re = body
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*\*\//g, '\0')
    .replace(/\/\*\*/g, '\x01')
    .replace(/\*\*/g, '\x02')
    .replace(/\*/g, '[^/]*')
    .replace(/\?/g, '[^/]')
    .replace(/\0/g, '(?:.*/)?')
    .replace(/\x01/g, '/.*')
    .replace(/\x02/g, '.*');
  const wildLast = /[*?]/.test(body.split('/').pop());
  return new RegExp(`^${anchored ? '' : '(?:.*/)?'}${re}${dirOnly ? '/.*' : wildLast ? '' : '(?:/.*)?'}$`);
};

export function parseCodeowners(text) {
  return text
    .split('\n')
    .map((l) => l.replace(/(^|\s)#.*$/, '').trim())
    .filter(Boolean)
    .map((l) => {
      const [pat, ...owners] = l.split(/\s+/);
      return { re: globRe(pat), owners: owners.map((o) => o.replace(/^@/, '').toLowerCase()) };
    });
}

export const ownersOf = (rules, path) => rules.findLast((r) => r.re.test(path))?.owners ?? [];

export function requiredTeams(pr, repoCtx) {
  if (!repoCtx.requireCodeOwners) return new Set();
  const rules = parseCodeowners(repoCtx.codeowners ?? '');
  return new Set(pr.files.flatMap((f) => ownersOf(rules, f)));
}

export function groupOf(pr, layout, owners) {
  const repoCtx = owners.repos?.[pr.repo];
  if (!repoCtx || !pr.files) throw new Error('no file list or code owner data, so it cannot be grouped');
  const need = requiredTeams(pr, repoCtx);
  const i = layout.groups.findIndex((g) => need.has(g.team.toLowerCase()));
  return i < 0 ? layout.groups.length - 1 : i;
}

function askIds(group, pr, config, owners) {
  const logins = group.ask ?? owners.teams?.[group.team] ?? [];
  return logins.filter((l) => l !== pr.author).map((l) => config.reviewers?.[l]).filter(Boolean);
}

const mentionFor = (group, prs, config, owners) => {
  const ids = [...new Set(prs.flatMap((p) => askIds(group, p, config, owners)))].sort();
  return group.mention.replace('{who}', () => orList(ids));
};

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

export function decide(pr, thread, config) {
  if (pr.state !== 'OPEN') return { skip: pr.state === 'MERGED' ? 'merged' : 'closed' };
  if (pr.isDraft) return { skip: 'draft' };
  const reviews = (pr.reviews ?? []).filter((r) => !r.bot && isHuman(r.author, pr.author));
  const current = (pr.latestReviews ?? []).filter((r) => !r.bot && isHuman(r.author, pr.author));
  if (current.some((r) => r.state === 'APPROVED')) return { skip: 'already approved' };
  if (pr.conflicting) return { skip: 'merge conflicts' };
  if ((pr.checks ?? []).some((c) => c.bucket === 'fail')) return { skip: 'required checks failing' };
  if ((pr.checks ?? []).some((c) => c.bucket === 'pending')) return { skip: 'CI pending' };
  if (!thread) return { post: true };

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
  return { skip: 'nothing changed since the last ping or review' };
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

// ---- plan ----

const ref = (pr) => `${pr.repo}#${pr.number}`;

// Pull requests above and below `pr` in its stack, within the batch.
const stackOf = (pr, prs) => {
  const up = (p) => prs.find((q) => q !== p && q.repo === p.repo && q.branch === p.baseBranch);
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
export function buildPlan({ prs: allPrs, history: allHistory, config, owners = {}, now = new Date(), dryRun = false }) {
  const actions = [];
  const add = (a) => {
    const id = `a${actions.length + 1}`;
    actions.push({ id, ...a });
    return id;
  };
  for (const channel of new Set(allPrs.map((p) => channelOf(p, config)))) {
    const prs = allPrs.filter((p) => channelOf(p, config) === channel);
    planChannel({ prs, history: historyOf(allHistory, channel, config), config, owners, channel, add });
  }
  const hold = offHours(now, config);
  const final = hold
    ? actions.map((a) => (a.kind === 'send' ? { id: a.id, kind: 'hold', pr: a.pr, channel_id: a.args.channel_id, reason: hold, message: a.args.message } : a.kind === 'needs-reply' ? { ...a, kind: 'hold', reason: hold } : a))
    : actions;
  const plan = { generatedAt: now.toISOString(), dryRun, actions: final };
  selfCheck(plan, allPrs);
  return plan;
}

function planChannel({ prs, history, config, owners, channel, add }) {
  const base = { channel_id: channel, reply_broadcast: false, unfurl_app_links: false };
  const multi = new Set(prs.map((p) => p.repo)).size > 1;
  const layout = config.layouts?.[channel];
  const fresh = new Map();
  for (const pr of prs) {
    const thread = findThread(history, config, pr);
    const d = decide(pr, thread, config);
    const parentOut = d.post && pr.parent && !prs.some((p) => p.repo === pr.repo && p.number === pr.parent) && !findThread(history, config, { url: parentUrl(pr) });
    if (parentOut) add({ kind: 'skip', pr: ref(pr), reason: `parent #${pr.parent} not pinged` });
    else if (d.skip) add({ kind: 'skip', pr: ref(pr), reason: d.skip });
    else if (d.post) {
      let gi = -1;
      if (layout) {
        try {
          gi = groupOf(pr, layout, owners);
        } catch (e) {
          add({ kind: 'skip', pr: ref(pr), reason: e.message });
          continue;
        }
      }
      const g = layout?.groups[gi];
      if (g?.mention && !askIds(g, pr, config, owners).length) add({ kind: 'skip', pr: ref(pr), reason: `nobody in ${g.team} to ask` });
      else {
        const ts = relatedThread(pr, prs, history, config);
        const key = `${ts ?? ''}|${gi}|${g?.mention ? pr.author : ''}`;
        fresh.set(key, { thread: ts, gi, group: g, prs: [...(fresh.get(key)?.prs ?? []), pr] });
      }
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
    const mention = layoutGroup?.mention ? `\n${mentionFor(layoutGroup, group, config, owners)}` : '';
    const topId = add({ kind: 'send', pr: group.map(ref), args: { ...base, ...(thread ? { thread_ts: thread } : {}), message: topLevelText(group, config) + mention } });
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
      if (a.kind === 'hold') return `hold  ${[a.pr].flat().join(', ')}: ${a.reason}`;
      if (a.kind === 'needs-reply') return `needs-reply  ${a.channel_id} ${a.pr}: thread ${a.thread_ts}, "${a.question.text}"`;
      const where = a.args.thread_ts ? `thread ${a.args.thread_ts}` : a.threadTsFrom ? `thread of ${a.threadTsFrom}` : 'top-level';
      return `send  ${a.args.channel_id} ${where}\n${a.args.message.replace(/^/gm, '      ')}`;
    })
    .join('\n');
}

// ---- gh (the only impure part) ----

const gh = (args) => JSON.parse(execFileSync('gh', args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }));

// A GitHub App reviewer such as `cursor` has no [bot] suffix, so only its type marks it.
const THREADS = 'query($o:String!,$r:String!,$n:Int!){repository(owner:$o,name:$r){pullRequest(number:$n){reviews(last:100){nodes{author{__typename login}}} reviewThreads(first:100){nodes{isResolved comments(last:1){nodes{author{login}}}}}}}}';

// `gh pr checks` exits non-zero while checks fail or run, but still prints the JSON.
function requiredChecks(repo, number) {
  try {
    return gh(['pr', 'checks', String(number), '-R', repo, '--required', '--json', 'name,bucket']);
  } catch (e) {
    try {
      return JSON.parse(e.stdout || '[]');
    } catch {
      return [];
    }
  }
}

const ghLines = (args) => execFileSync('gh', args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }).split('\n').filter(Boolean);
const notFound = (e) => /404|Not Found/.test(`${e.stderr}${e.message}`);

// Changed paths, both sides of a rename, because a move touches the owner of the old path too.
const changedFiles = (repo, number) => ghLines(['api', `repos/${repo}/pulls/${number}/files`, '--paginate', '--jq', '.[] | .filename, (.previous_filename // empty)']);

export function fetchOwners(prs, config) {
  const owners = { repos: {}, teams: {} };
  const grouped = prs.filter((p) => config.layouts?.[channelOf(p, config)]);
  for (const repo of new Set(grouped.map((p) => p.repo))) {
    const branch = gh(['repo', 'view', repo, '--json', 'defaultBranchRef']).defaultBranchRef.name;
    const rules = gh(['api', `repos/${repo}/rules/branches/${branch}`]);
    let codeowners = '';
    for (const path of ['.github/CODEOWNERS', 'CODEOWNERS', 'docs/CODEOWNERS']) {
      try {
        codeowners = execFileSync('gh', ['api', `repos/${repo}/contents/${path}`, '-H', 'Accept: application/vnd.github.raw+json'], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
        break;
      } catch (e) {
        if (!notFound(e)) throw e;
      }
    }
    owners.repos[repo] = { codeowners, requireCodeOwners: rules.some((r) => r.type === 'pull_request' && r.parameters?.require_code_owner_review) };
  }
  for (const team of new Set(grouped.flatMap((p) => config.layouts[channelOf(p, config)].groups.filter((g) => g.mention && !g.ask).map((g) => g.team)))) {
    const [org, slug] = team.split('/');
    owners.teams[team] = ghLines(['api', `orgs/${org}/teams/${slug}/members`, '--paginate', '--jq', '.[].login']);
  }
  return owners;
}

export function fetchPr(repo, number, { files = false } = {}) {
  const v = gh(['pr', 'view', String(number), '-R', repo, '--json', 'number,title,url,isDraft,state,headRefName,baseRefName,mergeable,mergeStateStatus,author,reviewRequests,reviews,latestReviews,commits']);
  const [o, r] = repo.split('/');
  const parent = gh(['pr', 'list', '-R', repo, '--head', v.baseRefName, '--state', 'open', '--json', 'number'])[0]?.number ?? null;
  const t = gh(['api', 'graphql', '-f', `query=${THREADS}`, '-f', `o=${o}`, '-f', `r=${r}`, '-F', `n=${number}`]);
  const bots = new Set(t.data.repository.pullRequest.reviews.nodes.filter((n) => n.author?.__typename === 'Bot').map((n) => n.author.login));
  return {
    repo,
    number: v.number,
    title: v.title,
    url: v.url,
    branch: v.headRefName,
    baseBranch: v.baseRefName,
    parent,
    conflicting: v.mergeStateStatus === 'DIRTY' || v.mergeable === 'CONFLICTING',
    checks: requiredChecks(repo, number),
    isDraft: v.isDraft,
    state: v.state,
    author: v.author?.login,
    reviewRequests: v.reviewRequests.map((q) => ({ login: q.login, slug: q.slug })),
    reviews: v.reviews.map((x) => ({ author: x.author?.login, bot: bots.has(x.author?.login), state: x.state, submittedAt: x.submittedAt })),
    latestReviews: v.latestReviews.map((x) => ({ author: x.author?.login, bot: bots.has(x.author?.login), state: x.state, submittedAt: x.submittedAt })),
    commits: v.commits.map((c) => ({ date: c.committedDate })),
    threads: t.data.repository.pullRequest.reviewThreads.nodes.map((n) => ({ resolved: n.isResolved, lastAuthor: n.comments.nodes[0]?.author?.login })),
    ...(files ? { files: changedFiles(repo, number) } : {}),
  };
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
  if (opt.help) return console.log('usage: ping.mjs --history history.json (a JSON array, or an object keyed by channel id) [--config ping.json] [--pr ref]... [--pr-data prs.json] [--owners-data owners.json] [--out plan.json] [--dry-run]');
  const configPath = opt.config ?? process.env.PING_CONFIG ?? defaultConfigPath();
  const config = JSON.parse(readFileSync(configPath, 'utf8'));
  for (const k of ['channel', 'user', 'repos']) if (!config[k]) throw new Error(`config is missing "${k}"`);
  for (const [ch, l] of Object.entries(config.layouts ?? {})) {
    const ok = (g) => /^[^/]+\/[^/]+$/.test(g.team) && (g.mention === undefined || (typeof g.mention === 'string' && g.mention.includes('{who}'))) && (g.ask === undefined || Array.isArray(g.ask));
    if (!Array.isArray(l.groups) || !l.groups.length || !l.groups.every(ok)) throw new Error(`layouts.${ch} needs "groups", each with a "team" as org/slug, a "mention" containing {who} if set, and an "ask" list if set`);
  }
  const history = opt.history ? JSON.parse(readFileSync(opt.history, 'utf8')) : (() => { throw new Error('--history is required'); })();
  let prs;
  if (opt['pr-data']) prs = JSON.parse(readFileSync(opt['pr-data'], 'utf8'));
  else {
    const refs = opt.pr.length
      ? opt.pr.map((p) => parseRef(p, config.repos))
      : config.repos.flatMap((repo) => gh(['pr', 'list', '-R', repo, '--author', '@me', '--state', 'open', '--json', 'number']).map((p) => ({ repo, number: p.number })));
    prs = refs.map((r) => fetchPr(r.repo, r.number, { files: !!config.layouts?.[channelOf({ repo: r.repo }, config)] }));
  }
  const owners = opt['owners-data'] ? JSON.parse(readFileSync(opt['owners-data'], 'utf8')) : fetchOwners(prs, config);
  const plan = buildPlan({ prs, history, config, owners, now: opt.now ? new Date(opt.now) : new Date(), dryRun: !!opt.dryRun });
  const out = opt.out ?? planPathFor(configPath, config);
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, JSON.stringify(plan, null, 2) + '\n');
  console.log(preview(plan));
  console.log(`\nplan: ${out}${plan.dryRun ? ' (dry run: nothing may be sent)' : ''}`);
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
