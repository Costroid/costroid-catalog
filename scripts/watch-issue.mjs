// Opens one issue when the daily watch fails, or updates the one that is open, so a failure is seen the day it
// happens. It names the newest failed run, the run that began the failure, and what each failed check printed.
// It never closes an issue: a person reads the run, fixes the cause and closes it.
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

export function issueBody({ newest, first, checks, runUrl }) {
  const sections = checks.map(({ name, report }) => {
    const said =
      report.trim() === ''
        ? `The \`${name}\` job failed before it printed a result. Its log is in the run.`
        : fenced(name === 'pages' ? summarise(report) : report.trimEnd());
    return `## ${name}\n\n${said}`;
  });
  return [
    `The scheduled watch has failed on every run since ${day(first.created_at)}. Read the newest run, fix the cause, and close this issue. The watch updates this issue on each failure and never closes it.`,
    '',
    `- Newest failed run: [${newest.id}](${runUrl(newest)}), ${day(newest.created_at)}`,
    `- First failed run: [${first.id}](${runUrl(first)}), ${day(first.created_at)}`,
    `- Failed checks: ${checks.map(({ name }) => `\`${name}\``).join(', ')}`,
    '',
    ...sections.flatMap((section) => [section, '']),
  ].join('\n');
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

export async function report(env) {
  const repo = env.GITHUB_REPOSITORY;
  const api = githubApi({ apiUrl: env.GITHUB_API_URL, token: env.GITHUB_TOKEN });
  const checks = [
    { name: 'pages', result: env.PAGES_RESULT, report: decode(env.PAGES_REPORT) },
    { name: 'ending', result: env.ENDING_RESULT, report: decode(env.ENDING_REPORT) },
  ].filter(({ result }) => result === 'failure');
  if (checks.length === 0) return 'No check failed. No issue was opened or updated.';
  const newest = await api('GET', `/repos/${repo}/actions/runs/${env.GITHUB_RUN_ID}`);
  const first = await firstFailed(api, repo, newest);
  const runUrl = ({ id }) => `${env.GITHUB_SERVER_URL}/${repo}/actions/runs/${id}`;
  const body = issueBody({ newest, first, checks, runUrl });
  const open = await api('GET', `/repos/${repo}/issues?state=open&creator=${encodeURIComponent(BOT)}&per_page=100`);
  const existing = open.find(({ title, pull_request }) => title === TITLE && !pull_request);
  if (existing) {
    await api('PATCH', `/repos/${repo}/issues/${existing.number}`, { body });
    return `Updated issue #${existing.number}.`;
  }
  const created = await api('POST', `/repos/${repo}/issues`, { title: TITLE, body });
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
