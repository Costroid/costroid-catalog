// Opens one issue when the daily watch fails, updates it on each failure, and closes it when every check passes. It
// names the newest failed run, the run that began the failure, and what each failed check printed. An edit to an
// issue notifies no one, so the issue is assigned to a maintainer, and a finding it does not hold yet is also written
// as a comment.
import { fileURLToPath } from 'node:url';

export const TITLE = 'The daily watch is failing';
const BOT = 'github-actions[bot]';
const MAX_REPORT = 20000;

// The lines of a page comparison that say what moved: the verdict, each parser error and the row counts per
// sheet, then its closing line. The rows themselves stay in the run's log.
export function summarise(report) {
  const lines = report.trimEnd().split('\n');
  const detail = lines.findIndex((line) => line.startsWith('## '));
  if (detail < 0) return lines.join('\n');
  return [...lines.slice(0, detail), '…', lines.at(-1)].join('\n');
}

// A fence longer than any run of backticks in the text, so a page's own text never closes it. Text in a code
// block also mentions no one.
function fenced(text) {
  const longest = Math.max(2, ...[...text.matchAll(/`+/g)].map(([run]) => run.length));
  const fence = '`'.repeat(longest + 1);
  const clipped = text.length > MAX_REPORT ? `${text.slice(0, MAX_REPORT)}\n… (the rest is in the run's log)` : text;
  return `${fence}text\n${clipped}\n${fence}`;
}

const day = (timestamp) => timestamp.slice(0, 10);

const silent = (name) => `The \`${name}\` job failed before it printed a result. Its log is in the run.`;

export function issueBody({ newest, first, checks, runUrl }) {
  const sections = checks.map(({ name, report }) => {
    const said = report.trim() === '' ? silent(name) : fenced(name === 'pages' ? summarise(report) : report.trimEnd());
    return `## ${name}\n\n${said}`;
  });
  return [
    `The scheduled watch has failed on every run since ${day(first.created_at)}. Read the newest run and fix the cause. The watch updates this issue on each failure, comments when a failure has something new in it, and closes it on the first run that passes.`,
    '',
    `- Newest failed run: [${newest.id}](${runUrl(newest)}), ${day(newest.created_at)}`,
    `- First failed run: [${first.id}](${runUrl(first)}), ${day(first.created_at)}`,
    `- Failed checks: ${checks.map(({ name }) => `\`${name}\``).join(', ')}`,
    '',
    ...sections.flatMap((section) => [section, '']),
  ].join('\n');
}

// The lines that name one thing to act on, and the part of each that names it. The rest of a line can change from
// day to day without the finding being new: the days left, the row counts, the words around a parser's error.
const FINDINGS = [
  /^The \S+ parser cannot read its page:/,
  /^\| [a-z][a-z-]* (?=\|(?! 0 \| 0 \| 0 \|))/,
  /^.+: no sheet prices it$/,
  /^.+: its price (?=.*, with no later price\.)/,
  /^.+: its page announces .+, and no sheet prices it\./,
  /^The `\w+` job failed before it printed a result\./,
];
const findingOf = (line) => FINDINGS.map((pattern) => pattern.exec(line)?.[0]).find(Boolean);

// The findings of this run that the open issue's text does not hold.
function newFindings(checks, issueText) {
  const known = new Set((issueText ?? '').split('\n').map(findingOf));
  return checks
    .flatMap(({ name, report }) => (report.trim() === '' ? [silent(name)] : report.split('\n')))
    .filter((line) => findingOf(line) && !known.has(findingOf(line)));
}

function commentBody(found, run, runUrl) {
  return [`New in the run of ${day(run.created_at)}, [${run.id}](${runUrl(run)}):`, '', fenced(found.join('\n'))].join(
    '\n',
  );
}

function githubApi({ apiUrl, token }) {
  return async (method, path, body) => {
    const response = await fetch(`${apiUrl}${path}`, {
      method,
      headers: {
        accept: 'application/vnd.github+json',
        authorization: `Bearer ${token}`,
        'x-github-api-version': '2022-11-28',
        ...(body ? { 'content-type': 'application/json' } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    const text = await response.text();
    if (!response.ok) throw new Error(`${method} ${path} answered ${response.status}: ${text.slice(0, 200)}`);
    return text === '' ? null : JSON.parse(text);
  };
}

// The earliest run of the failure that is still going on: walking back from this run, every completed run that
// failed, up to the newest one that passed. A cancelled run neither starts nor ends it.
async function firstFailed(api, repo, run) {
  const branch = encodeURIComponent(run.head_branch);
  const { workflow_runs: runs } = await api(
    'GET',
    `/repos/${repo}/actions/workflows/${run.workflow_id}/runs?branch=${branch}&status=completed&per_page=100`,
  );
  let first = run;
  for (const earlier of runs.filter(({ id, created_at }) => id !== run.id && created_at < run.created_at)) {
    if (earlier.conclusion === 'success') break;
    if (earlier.conclusion === 'failure') first = earlier;
  }
  return first;
}

const decode = (value) => Buffer.from(value ?? '', 'base64').toString('utf8');

async function closeIssue(api, repo, issue, run, runUrl) {
  if (!issue) return 'Every check passed. No issue is open.';
  const body = `Every check passed in the run of ${day(run.created_at)}, [${run.id}](${runUrl(run)}).`;
  await api('POST', `/repos/${repo}/issues/${issue.number}/comments`, { body });
  await api('PATCH', `/repos/${repo}/issues/${issue.number}`, { state: 'closed' });
  return `Closed issue #${issue.number}.`;
}

export async function report(env) {
  const repo = env.GITHUB_REPOSITORY;
  const api = githubApi({ apiUrl: env.GITHUB_API_URL, token: env.GITHUB_TOKEN });
  const all = [
    { name: 'models', result: env.MODELS_RESULT, report: decode(env.MODELS_REPORT) },
    { name: 'pages', result: env.PAGES_RESULT, report: decode(env.PAGES_REPORT) },
    { name: 'ending', result: env.ENDING_RESULT, report: decode(env.ENDING_REPORT) },
  ];
  const checks = all.filter(({ result }) => result === 'failure');
  if (checks.length === 0 && !all.every(({ result }) => result === 'success'))
    return 'No check failed and not every check ran. No issue was changed.';
  const newest = await api('GET', `/repos/${repo}/actions/runs/${env.GITHUB_RUN_ID}`);
  const runUrl = ({ id }) => `${env.GITHUB_SERVER_URL}/${repo}/actions/runs/${id}`;
  const open = await api('GET', `/repos/${repo}/issues?state=open&creator=${encodeURIComponent(BOT)}&per_page=100`);
  const existing = open.find(({ title, pull_request }) => title === TITLE && !pull_request);
  if (checks.length === 0) return closeIssue(api, repo, existing, newest, runUrl);
  const first = await firstFailed(api, repo, newest);
  const body = issueBody({ newest, first, checks, runUrl });
  const assignees = [env.WATCH_ASSIGNEE];
  if (existing) {
    const path = `/repos/${repo}/issues/${existing.number}`;
    const found = newFindings(checks, existing.body);
    await api('PATCH', path, existing.assignees?.length > 0 ? { body } : { body, assignees });
    if (found.length > 0) await api('POST', `${path}/comments`, { body: commentBody(found, newest, runUrl) });
    return `Updated issue #${existing.number}.`;
  }
  const created = await api('POST', `/repos/${repo}/issues`, { title: TITLE, body, assignees });
  return `Opened issue #${created.number}.`;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    console.log(await report(process.env));
  } catch (error) {
    console.error(error.message);
    process.exit(1);
  }
}
