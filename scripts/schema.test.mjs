import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';

import Ajv2020 from 'ajv/dist/2020.js';

const ROOT = join(import.meta.dirname, '..');
const readJson = (...path) => JSON.parse(readFileSync(join(ROOT, ...path), 'utf8'));
const validate = new Ajv2020({ strict: false }).compile(readJson('schema', 'v0.1', 'catalog.schema.json'));

test('takes a unit price of zero only with a note that quotes the page', () => {
  const [name] = readdirSync(join(ROOT, 'sheets', '0.4.8')).filter((file) => file.startsWith('cursor-'));
  const sheet = readJson('sheets', '0.4.8', name);
  const at = sheet.rows.findIndex(({ RowType }) => RowType === 'unit_price');
  const accepts = (fields) => validate({ ...sheet, rows: sheet.rows.with(at, { ...sheet.rows[at], ...fields }) });
  assert.ok(accepts({}));
  assert.ok(accepts({ ListUnitPrice: '0', Note: 'The page prints this price as "free".' }));
  for (const fields of [
    { ListUnitPrice: '0' },
    { ListUnitPrice: '0', Note: 'The cell is empty.' },
    { ListUnitPrice: '0.00', Note: 'The page prints this price as "free".' },
    { ListUnitPrice: '-1' },
  ])
    assert.ok(!accepts(fields), JSON.stringify(fields));
});

test('takes no fallback of zero', () => {
  const [name] = readdirSync(join(ROOT, 'sheets', '0.4.8')).filter((file) => file.startsWith('cursor-'));
  const sheet = readJson('sheets', '0.4.8', name);
  const rows = sheet.rows.map((row) => (row.RowType === 'fallback' ? { ...row, ListUnitPrice: '0' } : row));
  assert.ok(!validate({ ...sheet, rows }));
});
