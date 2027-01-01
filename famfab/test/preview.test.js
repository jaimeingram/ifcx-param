/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// The server of the preview, with written replies in place of a model. The page itself is looked at by hand.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { chmodSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { request as plainRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { bake, evaluator, volume, withDefaults } from '../src/engine.js';
import { imageBlock } from '../src/jobs.js';
import { createPreview } from '../src/preview.js';

const skill = readFileSync(new URL('../skill/SKILL.md', import.meta.url), 'utf8');
const bookcase = JSON.parse(/^```json document\n([\s\S]*?)^```$/m.exec(skill)[1]);
const mm = (q) => ({ q: String(q), u: 'mm' });
const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC';
const reply = (stop_reason, content) => ({ stop_reason, content, usage: { input_tokens: 10, cache_read_input_tokens: 5, output_tokens: 3 } });
const use = (name, input) => reply('tool_use', [{ type: 'tool_use', id: 'toolu_1', name, input }]);
const say = (text) => reply('end_turn', [{ type: 'text', text }]);
const shelves = (n) => use('param_edit', { ops: [{ op: 'replace', path: '/inputs/shelves/default', value: n }] });

const open = [];
after(() => { for (const { server, folder } of open) { server.closeAllConnections(); server.close(); rmSync(folder, { recursive: true, force: true }); } });

/** A preview that listens, with `post` for its calls and `sent`, the requests to the model. */
async function start(options = {}, replies = []) {
  const folder = options.folder ?? mkdtempSync(join(tmpdir(), 'famfab-'));
  const sent = [];
  const send = async (params, { signal }) => {
    sent.push(params);
    const next = replies.shift();
    return typeof next === 'function' ? next(signal) : next;
  };
  const { server, token } = createPreview({ send, model: 'claude-test', maxTurns: 10, ...options, folder });
  await new Promise((done) => { server.listen(0, '127.0.0.1', done); });
  open.push({ server, folder });
  const url = `http://127.0.0.1:${server.address().port}/`;
  let revision = 0;
  const post = async (name, body = {}, more = {}) => {
    const response = await fetch(`${url}api/${name}`, { method: 'POST', headers: { 'x-famfab-token': token }, body: JSON.stringify({ revision, ...body }), ...more });
    const lines = (await response.text()).trim().split('\n').map((line) => JSON.parse(line));
    revision = (lines.at(-1).done ?? lines.at(-1)).revision ?? revision;
    return { status: response.status, lines, ...lines.at(-1) };
  };
  return { url, token, post, sent, folder, replies };
}

test('only the page that was opened gets an answer', async () => {
  const { url, token, sent } = await start({ doc: bookcase });
  const status = (path, headers = {}, method = 'POST') => new Promise((done, fail) => {
    plainRequest(url + path, { method, headers }, (response) => { response.resume(); done(response.statusCode); }).on('error', fail).end(method === 'POST' ? '{}' : undefined);
  });
  for (const name of ['state', 'solids', 'refine', 'generate', 'undo', 'export']) {
    assert.equal(await status(`api/${name}`), 403, name);
    assert.equal(await status(`api/${name}`, { 'x-famfab-token': 'x'.repeat(token.length) }), 403, name);
    assert.equal(await status(`api/${name}`, { 'x-famfab-token': token, host: 'evil.example' }), 403, name);
  }
  assert.equal(await status('api/state', { 'x-famfab-token': token }, 'GET'), 404);
  assert.equal(await status('../package.json', {}, 'GET'), 404);
  assert.equal(await status('constructor', {}, 'GET'), 404);
  assert.equal(await status('api/constructor', { 'x-famfab-token': token }), 404);
  for (const name of ['', 'page.js', 'three.module.js', 'three.core.js', 'OrbitControls.js']) {
    const response = await fetch(url + name);
    assert.equal(response.status, 200, name);
    assert.match(response.headers.get('content-security-policy'), /default-src 'none'/);
    const text = await response.text();
    assert.ok(!text.includes(token), 'the token is only in the address');
    assert.doesNotMatch(text, /from 'three'/, name);
  }
  assert.equal(sent.length, 0);
});

test('the solids, the checks and the files follow the sizes', async () => {
  const { post } = await start({ doc: bookcase, name: 'bookcase' });
  const values = { width: mm(1200), thickness: mm(20), shelves: 2 };
  const { ok, meshes, warnings } = await post('solids', { values });
  const expected = volume(bake(withDefaults(bookcase, values)));
  assert.equal(ok, true);
  assert.ok(Math.abs(volume(meshes) - expected) < 1);
  assert.equal(warnings.length, 1, 'a board of 1160 mm bends');
  const refused = await post('solids', { values: { shelves: 8, height: mm(600) } });
  assert.deepEqual([refused.ok, refused.message], [false, bookcase.checks.shelvesFit.message.en]);
  assert.match((await post('solids', { values: { width: mm(9000) } })).message, /range/);
  assert.match((await post('solids', { values: { nothing: 1 } })).message, /nothing/);
  assert.match((await post('export', { format: 'ifc4', values: { nothing: 1 }, manufacturer: 'X', uri: 'https://example.org/b' })).error, /no input nothing/);

  const facts = { manufacturer: 'Example Ltd', uri: 'https://example.org/b' };
  assert.match((await post('export', { format: 'ifc4', values })).error, /no manufacturer/);
  assert.match((await post('export', { format: 'constructor', values, ...facts })).error, /no such format/);
  assert.match((await post('export', { format: 'ifc4', values: { width: mm(9000) }, ...facts })).error, /range/);
  const { text, file } = await post('export', { format: 'ifcx', values, ...facts });
  assert.equal(file, 'bookcase.ifcx');
  const { data } = JSON.parse(text);
  const stored = volume(data.flatMap(({ attributes }) => attributes?.['usd::usdgeom::mesh'] ?? []).map(({ points, faceVertexIndices }) => ({ positions: points.flat(), indices: faceVertexIndices })));
  assert.ok(Math.abs(stored - expected) < 1, 'the file has the sizes of the sliders');
  const definition = JSON.parse(data.find(({ attributes }) => attributes?.['ifcxparam::definition']).attributes['ifcxparam::definition']);
  assert.deepEqual(definition.inputs.width.default, mm(900), 'and the definition keeps its defaults');
});

test('a definition is made from an image, changed, and the change undone', async () => {
  const hall = { ...bookcase, id: 'example.org/famfab/hall' };
  const { post, sent, folder } = await start({}, [use('param_check', { doc: hall }), say('A bookcase.'), shelves(5), say('Five.'), shelves(6), reply('refusal', [])]);
  assert.equal((await post('state')).doc, undefined);
  assert.match((await post('solids', { values: {} })).error, /no definition yet/);
  assert.match((await post('generate', { image: Buffer.from('text').toString('base64') })).error, /no PNG/);
  assert.equal(sent.length, 0);

  const made = await post('generate', { image: PNG, name: 'Hall', notes: 'Oak', detail: 'quick' });
  assert.deepEqual(made.lines.map(({ turn }) => turn), [1, 2, undefined]);
  assert.deepEqual([made.done.ok, made.done.doc, made.done.guessed.length, made.done.canUndo], [true, hall, 6, false]);
  assert.match(made.done.image, /^data:image\/png;base64,/);
  assert.match(sent[0].messages[0].content[1].text, /quick[\s\S]*Name: Hall\nNotes: Oak/);

  const changed = await post('refine', { instruction: 'Five shelves', withImage: true });
  assert.deepEqual([changed.done.ok, changed.done.changed, changed.done.canUndo], [true, ['/inputs/shelves/default'], true]);
  assert.equal(sent[2].messages[0].content[0].type, 'image');
  const failed = await post('refine', { instruction: 'Six shelves' });
  assert.deepEqual([failed.done.ok, failed.done.doc.inputs.shelves.default], [false, 5], 'a failure changes nothing');
  assert.equal(sent[4].messages[0].content.length, 1, 'no image unless asked');
  const undone = await post('undo');
  assert.deepEqual([undone.doc, undone.canUndo], [hall, false]);

  assert.deepEqual(readdirSync(folder).sort(), ['hall.preview-1.definition.json', 'hall.preview-1.report.json', 'hall.preview-2.definition.json', 'hall.preview-2.report.json', 'hall.preview-3.draft.json', 'hall.preview-3.report.json']);
  assert.equal(JSON.parse(readFileSync(join(folder, 'hall.preview-2.definition.json'), 'utf8')).inputs.shelves.default, 5);
});

test('one job at a time, and it ends with the page', async () => {
  let asked;
  const reached = new Promise((done) => { asked = done; });
  let stopped;
  const aborted = new Promise((done) => { stopped = done; });
  const hang = (signal) => new Promise((done, fail) => { signal.addEventListener('abort', () => { stopped(); fail(new Error('aborted')); }); asked(); });
  const { post, sent, replies, folder } = await start({ doc: bookcase, name: 'b', image: imageBlock(Buffer.from(PNG, 'base64')) }, [shelves(5), hang]);
  const page = new AbortController();
  const first = post('refine', { instruction: 'Five' }, { signal: page.signal }).catch((error) => error);
  await reached;
  assert.equal((await post('refine', { instruction: 'Six' })).status, 409);
  assert.match((await post('undo')).error, /still at work/);
  assert.equal((await post('solids', { values: {} })).ok, true, 'the sliders go on');
  page.abort();
  assert.equal((await first).name, 'AbortError');
  await aborted;
  assert.equal(sent.length, 2, 'nothing more is asked');
  while ((await post('undo')).error) await new Promise((done) => { setTimeout(done, 50); });
  assert.equal(JSON.parse(readFileSync(join(folder, 'b.preview-1.draft.json'), 'utf8')).inputs.shelves.default, 5);
  replies.push(shelves(7), say('Seven.'));
  assert.equal((await post('refine', { instruction: 'Seven' })).done.ok, true, 'the next job runs');
});

test('previews in one folder keep apart, and a folder that takes no files costs nothing', async () => {
  // Neither gets its first reply before both have begun.
  let begun = 0;
  let release;
  const both = new Promise((done) => { release = done; });
  const later = (answer) => async () => { begun += 1; if (begun === 2) release(); await both; return answer; };
  const one = await start({ doc: bookcase, name: 'b' }, [later(shelves(5)), say('Five.')]);
  const two = await start({ doc: bookcase, name: 'b', folder: one.folder }, [later(shelves(6)), say('Six.')]);
  const files = (await Promise.all([one, two].map(({ post }) => post('refine', { instruction: 'More' })))).map(({ done }) => done.file);
  assert.equal(new Set(files).size, 2);
  assert.deepEqual(files.map((file) => JSON.parse(readFileSync(file, 'utf8')).inputs.shelves.default), [5, 6]);

  const shut = await start({ doc: bookcase }, [shelves(5)]);
  chmodSync(shut.folder, 0o500);
  try {
    assert.match((await shut.post('refine', { instruction: 'Five' })).error, /takes no files/);
  } finally { chmodSync(shut.folder, 0o700); }
  assert.equal(shut.sent.length, 0);
});

test('a page that shows an older definition is told', async () => {
  const { post, sent } = await start({ doc: bookcase }, [shelves(5), say('Five.')]);
  await post('refine', { instruction: 'Five' });
  for (const name of ['solids', 'export', 'undo', 'refine']) {
    const late = await post(name, { revision: 0, values: {}, format: 'ifcx', instruction: 'x' });
    assert.deepEqual([late.status, late.state.doc.inputs.shelves.default], [409, 5], name);
  }
  assert.equal(sent.length, 2);
});

test('a product that takes the kernel too long is given up, and the next one is shown', async () => {
  const side = 12;
  const holes = Array.from({ length: side * side }, (_, n) => ({
    id: `hole${n}`, op: 'extrude', at: { origin: [`= ${3 + 4 * (n % side)} in`, `= ${3 + 4 * Math.floor(n / side)} in`, '= -1 in'] }, profile: { op: 'circle', radius: '= 1 in' }, depth: '= 3 in',
  }));
  const plate = { ...bookcase, flex: undefined, inputs: { ...bookcase.inputs, plate: { type: 'boolean', default: true } }, representations: [{ identifier: 'Body', ops: [
    { id: 'slab', op: 'block', when: '= plate', x: ['= 0 in', '= 60 in'], y: ['= 0 in', '= 60 in'], z: ['= 0 in', '= 1 in'] },
    ...holes.map((hole) => ({ ...hole, when: '= plate' })),
    { id: 'cut', op: 'difference', when: '= plate', of: ['slab', ...holes.map(({ id }) => id)] },
    { ...bookcase.representations[0].ops[3], when: '= !plate' },
  ] }] };
  delete plate.flex;
  const { post } = await start({ doc: plate, seconds: 2 });
  const slow = post('solids', { values: {} });
  assert.equal((await post('state')).canAsk, true, 'the server answers meanwhile');
  assert.match((await slow).error, /stopped after 2 s/);
  assert.equal((await post('solids', { values: { plate: false } })).ok, true);
});

test('a canonical definition and an enum go out at their set sizes', async () => {
  const silencer = JSON.parse(readFileSync(new URL('../../docs/examples/splitter-silencer.json', import.meta.url), 'utf8'));
  const loaded = evaluator.load(bookcase);
  const canonical = JSON.parse(loaded.document.canonical);
  const facts = { manufacturer: 'Example Ltd', uri: 'https://example.org/b', format: 'ifcx' };
  const first = await start({ doc: canonical });
  assert.match((await first.post('export', { ...facts, values: { width: mm(1200) } })).text, /::width": 1\.2\b/);
  const second = await start({ doc: silencer });
  assert.match((await second.post('export', { ...facts, values: { lining: { enum: 'Lining', member: 'covered' } } })).text, /::lining": (\{[^}]*)?"covered"/);
});

test('the command opens without a key, and keeps one to itself', async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'famfab-'));
  const cli = fileURLToPath(new URL('../bin/famfab.js', import.meta.url));
  writeFileSync(join(cwd, 'b.json'), JSON.stringify(bookcase));
  const KEY = 'sk-ant-test-0123456789';
  const launch = (args, key) => new Promise((done) => {
    const child = spawn(process.execPath, [cli, 'preview', '--no-open', ...args], { cwd, env: { ...process.env, ANTHROPIC_API_KEY: key } });
    let text = '';
    for (const stream of [child.stdout, child.stderr]) stream.on('data', (chunk) => { text += chunk; if (/Ctrl\+C/.test(text)) done({ child, text }); });
    child.on('close', (status) => done({ status, text }));
  });
  try {
    for (const key of ['', KEY]) {
      const { child, text } = await launch(['b.json'], key);
      const [, url, token] = /(http:\/\/127\.0\.0\.1:\d+\/)#(\S+)/.exec(text);
      const state = await (await fetch(`${url}api/state`, { method: 'POST', headers: { 'x-famfab-token': token }, body: '{}' })).text();
      child.kill();
      assert.equal(JSON.parse(state).canAsk, key !== '');
      assert.ok(!(state + text).includes(KEY));
    }
    for (const [args, message] of [[['none.json'], /ENOENT/], [['--image', 'x.png'], /choose it on the page/], [['b.json', '--max-turns', '0'], /whole number/]]) {
      const wrong = await launch(args, '');
      assert.deepEqual([wrong.status, message.test(wrong.text)], [2, true], wrong.text);
    }
  } finally {
    rmSync(cwd, { recursive: true });
  }
});
