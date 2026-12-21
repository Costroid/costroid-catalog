import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import { issueBody, summarise, TITLE } from './watch-issue.mjs';

const SCRIPT = join(import.meta.dirname, 'watch-issue.mjs');
const WATCH = join(import.meta.dirname, '..', '.github', 'workflows', 'watch.yml');
const REPO = 'Costroid/costroid-catalog';
const TOKEN = 'token-for-the-stand-in';

const PAGES_TABLE = '| openai | 2 | 0 | 0 |\n| cursor | 34 | 0 | 7 |';

const PAGES_REPORT = [
  'page shape changed and prices changed',
  'The google parser cannot read its page: google: unread reroute under Gemini 9 Pro: "Gemini 9 Pro is deprecated."',
  '',
  '# Catalog pages retrieved 2026-12-05T15:34:56Z: diff against 0.4.5',
  '',
  'Rows compared by SkuPriceId with sheets from 0.4.5.',
  '',
  '| Sheet | Added | Removed | Changed |',
  '| ----- | ----- | ------- | ------- |',
  PAGES_TABLE,
  '',
  '## Added',
  '',
  '- `openai:gpt-9:global:standard:all:output`',
  '',
  '52 rows differ from 0.4.5. A new release carries them.',
  '',
].join('\n');

const ENDING_REPORT = [
  'prices of 0.4.6 end within 14 days of 2026-12-10 with no later price',
  'google gemini-9-pro: its price ends in 5 days, with no later price. Read the page again on 2026-12-15. The fallback prices the model from 2026-12-15 until a sheet carries a later price.',
  '1 model loses a price with nothing after it. A new release carries the price that follows, or the fallback prices the model from the day shown.',
  '',
].join('\n');

const MODELS_REPORT = [
  'models with no price in 0.4.6',
  'openai gpt-9: no sheet prices it',
  'google gemini-9: no sheet prices it',
  "LiteLLM's map names these models and is not the source of a price.",
  '',
].join('\n');

const run = (id, day, conclusion) => ({
  id,
  created_at: `${day}T06:17:00Z`,
  workflow_id: 9,
  head_branch: 'main',
  status: 'completed',
  conclusion,
});
const NEWEST = { ...run(105, '2026-12-05', null), status: 'in_progress' };
// Newest first, as the API lists them: a manual run passed on 2026-12-02 after the scheduled run of that day failed.
const HISTORY = [
  run(104, '2026-12-04', 'failure'),
  run(103, '2026-12-03', 'failure'),
  { ...run(102, '2026-12-02', 'success'), created_at: '2026-12-02T07:38:56Z' },
  run(101, '2026-12-02', 'failure'),
];

// A stand-in for the GitHub API. It reads each request whole before it answers, as the API does, and keeps what
// it was sent.
async function standIn(openIssues) {
  const requests = [];
  const server = createServer(async (request, response) => {
    let text = '';
    for await (const chunk of request) text += chunk;
    const url = new URL(request.url, 'http://stand-in');
    requests.push({
      method: request.method,
      path: url.pathname,
      query: Object.fromEntries(url.searchParams),
      authorization: request.headers.authorization,
      body: text === '' ? null : JSON.parse(text),
    });
    const answer = (status, value) => {
      response.writeHead(status, { 'content-type': 'application/json' });
      response.end(JSON.stringify(value));
    };
    const route = `${request.method} ${url.pathname}`;
    if (route === `GET /repos/${REPO}/actions/runs/105`) return answer(200, NEWEST);
    if (route === `GET /repos/${REPO}/actions/workflows/9/runs`) return answer(200, { workflow_runs: HISTORY });
    if (route === `GET /repos/${REPO}/issues`) return answer(200, openIssues);
    if (route === `PATCH /repos/${REPO}/issues/7`) return answer(200, { number: 7 });
    if (route === `POST /repos/${REPO}/issues/7/comments`) return answer(201, { id: 9 });
    if (route === `POST /repos/${REPO}/issues`) return answer(201, { number: 8 });
    return answer(404, { message: 'Not Found' });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { requests, url: `http://127.0.0.1:${server.address().port}`, close: () => server.close() };
}

const encoded = (text) => Buffer.from(text).toString('base64');

// Runs the script as the watch runs it, against the stand-in, and returns what it printed and what it sent.
async function watchIssue({
  models = 'success',
  pages = 'success',
  ending = 'success',
  modelsReport = '',
  pagesReport = '',
  endingReport = '',
  open = [],
  runId = '105',
}) {
  const api = await standIn(open);
  try {
    const child = spawn(process.execPath, [SCRIPT], {
      env: {
        GITHUB_API_URL: api.url,
        GITHUB_SERVER_URL: 'https://github.com',
        GITHUB_REPOSITORY: REPO,
        GITHUB_RUN_ID: runId,
        GITHUB_TOKEN: TOKEN,
        WATCH_ASSIGNEE: 'maintainer',
        MODELS_RESULT: models,
        MODELS_REPORT: encoded(modelsReport),
        PAGES_RESULT: pages,
        PAGES_REPORT: encoded(pagesReport),
        ENDING_RESULT: ending,
        ENDING_REPORT: encoded(endingReport),
      },
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => (stdout += chunk));
    child.stderr.on('data', (chunk) => (stderr += chunk));
    const status = await new Promise((resolve) => child.on('close', resolve));
    return { status, stdout, stderr, requests: api.requests };
  } finally {
    api.close();
  }
}

const sent = (requests, method) => requests.filter((request) => request.method === method);

describe('the issue the watch opens when it fails', () => {
  test('opens an issue with the newest run, the parser error, the row counts and the day the failure began', async () => {
    const { status, stdout, stderr, requests } = await watchIssue({ pages: 'failure', pagesReport: PAGES_REPORT });
    assert.equal(status, 0, stderr);
    assert.equal(stdout, 'Opened issue #8.\n');
    assert.ok(requests.every(({ authorization }) => authorization === `Bearer ${TOKEN}`));
    const listed = requests.find(({ method, path }) => method === 'GET' && path === `/repos/${REPO}/issues`);
    assert.deepEqual(listed.query, { state: 'open', creator: 'github-actions[bot]', per_page: '100' });
    const [opened] = sent(requests, 'POST');
    assert.equal(opened.body.title, TITLE);
    assert.deepEqual(opened.body.assignees, ['maintainer']);
    const { body } = opened.body;
    assert.match(body, /^The scheduled watch has failed on every run since 2026-12-03\./);
    assert.match(
      body,
      /^- Newest failed run: \[105\]\(https:\/\/github\.com\/Costroid\/costroid-catalog\/actions\/runs\/105\), 2026-12-05$/m,
    );
    assert.match(
      body,
      /^- First failed run: \[103\]\(https:\/\/github\.com\/Costroid\/costroid-catalog\/actions\/runs\/103\), 2026-12-03$/m,
    );
    assert.match(body, /^- Failed checks: `pages`$/m);
    assert.ok(body.includes('The google parser cannot read its page: google: unread reroute under Gemini 9 Pro'));
    assert.ok(body.includes('| openai | 2 | 0 | 0 |\n| cursor | 34 | 0 | 7 |'));
    assert.ok(body.includes('…\n52 rows differ from 0.4.5. A new release carries them.'));
    assert.ok(!body.includes('openai:gpt-9:global:standard:all:output'));
    assert.ok(!body.includes('## ending'));
    assert.equal(sent(requests, 'PATCH').length, 0);
  });

  test('names a model with no price before the page a parser cannot read', async () => {
    const { requests } = await watchIssue({
      models: 'failure',
      modelsReport: MODELS_REPORT,
      pages: 'failure',
      pagesReport: PAGES_REPORT,
    });
    const { body } = sent(requests, 'POST')[0].body;
    assert.match(body, /^- Failed checks: `models`, `pages`$/m);
    assert.ok(body.indexOf('openai gpt-9: no sheet prices it') < body.indexOf('The google parser cannot read'));
  });

  test('comments on the open issue once for each finding its text does not hold', async () => {
    const failing = {
      models: 'failure',
      modelsReport: MODELS_REPORT,
      pages: 'failure',
      pagesReport: PAGES_REPORT,
      ending: 'failure',
      endingReport: ENDING_REPORT,
    };
    const known = [
      'openai gpt-9: no sheet prices it',
      'The google parser cannot read its page: google: another sentence',
      'google gemini-9-pro: its price ends in 6 days, with no later price.',
      '| openai | 0 | 0 | 0 |',
      '| cursor | 12 | 0 | 7 |',
    ].join('\n');
    const first = await watchIssue({ ...failing, open: [{ number: 7, title: TITLE, body: known }] });
    assert.equal(first.status, 0, first.stderr);
    const [comment] = sent(first.requests, 'POST');
    assert.equal(comment.path, `/repos/${REPO}/issues/7/comments`);
    assert.equal(
      comment.body.body,
      [
        `New in the run of 2026-12-05, [105](https://github.com/${REPO}/actions/runs/105):`,
        '',
        '```text',
        'google gemini-9: no sheet prices it',
        '| openai | 2 | 0 | 0 |',
        '```',
      ].join('\n'),
    );
    const { body } = sent(first.requests, 'PATCH')[0].body;
    const again = await watchIssue({ ...failing, open: [{ number: 7, title: TITLE, body }] });
    assert.equal(sent(again.requests, 'POST').length, 0);
    assert.equal(sent(again.requests, 'PATCH').length, 1);
  });

  test('updates the open issue and opens no second one', async () => {
    const open = [
      { number: 5, title: 'Gemini prices', user: { login: 'someone' } },
      { number: 6, title: TITLE, pull_request: { url: 'https://example.com/pull/6' } },
      {
        number: 7,
        title: TITLE,
        body: `The google parser cannot read its page: google: an earlier error\n${PAGES_TABLE}`,
      },
    ];
    const { status, stdout, requests } = await watchIssue({ pages: 'failure', pagesReport: PAGES_REPORT, open });
    assert.equal(status, 0);
    assert.equal(stdout, 'Updated issue #7.\n');
    assert.equal(sent(requests, 'POST').length, 0);
    const [updated] = sent(requests, 'PATCH');
    assert.equal(updated.path, `/repos/${REPO}/issues/7`);
    assert.deepEqual(Object.keys(updated.body), ['body', 'assignees']);
    const taken = [{ ...open[2], assignees: [{ login: 'someone' }] }];
    const again = await watchIssue({ pages: 'failure', pagesReport: PAGES_REPORT, open: taken });
    assert.deepEqual(Object.keys(sent(again.requests, 'PATCH')[0].body), ['body']);
    assert.match(updated.body.body, /First failed run: \[103\]/);
  });

  test('a run that passes every check closes the open issue and names the run', async () => {
    const { status, stdout, requests } = await watchIssue({ open: [{ number: 7, title: TITLE }] });
    assert.equal(status, 0);
    assert.equal(stdout, 'Closed issue #7.\n');
    assert.equal(
      sent(requests, 'POST')[0].body.body,
      `Every check passed in the run of 2026-12-05, [105](https://github.com/${REPO}/actions/runs/105).`,
    );
    assert.deepEqual(sent(requests, 'PATCH')[0].body, { state: 'closed' });
    const quiet = await watchIssue({});
    assert.equal(quiet.stdout, 'Every check passed. No issue is open.\n');
    assert.ok(quiet.requests.every(({ method }) => method === 'GET'));
  });

  test('a run in which a check was cancelled changes no issue', async () => {
    const { status, stdout, requests } = await watchIssue({
      pages: 'cancelled',
      open: [{ number: 7, title: TITLE }],
    });
    assert.equal(status, 0);
    assert.equal(stdout, 'No check failed and not every check ran. No issue was changed.\n');
    assert.deepEqual(requests, []);
  });

  test('names what the ending check printed when it alone failed', async () => {
    const { requests } = await watchIssue({ ending: 'failure', endingReport: ENDING_REPORT });
    const { body } = sent(requests, 'POST')[0].body;
    assert.match(body, /^- Failed checks: `ending`$/m);
    assert.ok(body.includes(`## ending\n\n\`\`\`text\n${ENDING_REPORT.trimEnd()}\n\`\`\``));
    assert.ok(!body.includes('## pages'));
  });

  test('says a check failed before it printed when its job left no report', async () => {
    const { requests } = await watchIssue({ pages: 'failure', ending: 'failure', endingReport: ENDING_REPORT });
    const { body } = sent(requests, 'POST')[0].body;
    assert.match(body, /^- Failed checks: `pages`, `ending`$/m);
    assert.ok(body.includes('## pages\n\nThe `pages` job failed before it printed a result. Its log is in the run.'));
  });

  test('an API answer that is not a success fails the job', async () => {
    const { status, stderr, requests } = await watchIssue({
      pages: 'failure',
      pagesReport: PAGES_REPORT,
      runId: '999',
    });
    assert.equal(status, 1);
    assert.equal(stderr, `GET /repos/${REPO}/actions/runs/999 answered 404: {"message":"Not Found"}\n`);
    assert.deepEqual(
      requests.map(({ method }) => method),
      ['GET'],
    );
  });

  test('keeps page text inside a code block it cannot close', () => {
    const report =
      'page shape changed\nThe cursor parser cannot read its page: ```\n@someone [link](https://example.com)\n';
    const body = issueBody({
      newest: run(105, '2026-12-05', 'failure'),
      first: run(105, '2026-12-05', 'failure'),
      checks: [{ name: 'pages', report }],
      runUrl: ({ id }) => `https://github.com/${REPO}/actions/runs/${id}`,
    });
    assert.ok(body.includes(`\`\`\`\`text\n${report.trimEnd()}\n\`\`\`\``));
    assert.equal(summarise(report), report.trimEnd());
  });

  test('only the issue job of the watch may write issues, and only for a run on main', () => {
    const workflow = readFileSync(WATCH, 'utf8');
    const jobs = workflow
      .split(/^jobs:$/m)[1]
      .split(/^ {2}(?=\S)/m)
      .filter((job) => job.trim() !== '');
    const named = Object.fromEntries(jobs.map((job) => [job.split(':')[0], job]));
    assert.deepEqual(Object.keys(named), ['models', 'pages', 'ending', 'issue']);
    assert.equal(workflow.match(/issues: write/g).length, 1);
    assert.match(named.issue, /^ {4}needs: \[models, pages, ending\]$/m);
    assert.match(named.issue, /^ {4}if: \$\{\{ !cancelled\(\) && github\.ref == 'refs\/heads\/main' \}\}$/m);
    assert.match(named.issue, /^ {6}issues: write$/m);
    assert.match(workflow.split(/^jobs:$/m)[0], /^permissions:\n {2}contents: read\n/m);
  });
});
