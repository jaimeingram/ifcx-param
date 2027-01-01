/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// No model runs here: its replies are written out, and the command talks to a server of the test.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { author, changes, guesses, review } from '../src/author.js';
import { clean } from './helpers.js';

const skill = readFileSync(new URL('../skill/SKILL.md', import.meta.url), 'utf8');
const bookcase = JSON.parse(/^```json document\n([\s\S]*?)^```$/m.exec(skill)[1]);
const mm = (q) => ({ q: String(q), u: 'mm' });

let ids = 0;
const reply = (stop_reason, content) => ({ stop_reason, content, usage: { input_tokens: 10, cache_read_input_tokens: 5, output_tokens: 3 } });
const use = (...uses) => reply('tool_use', uses.map(([name, input]) => ({ type: 'tool_use', id: `toolu_${++ids}`, name, input })));
const say = (text) => reply('end_turn', [{ type: 'text', text }]);
const set = (path, value) => ({ op: 'replace', path, value });

/** Runs `author` against `replies`, and gives its result with the requests it sent. */
async function play(replies, options = {}) {
  const sent = [];
  const left = [...replies];
  const result = await author({
    content: [{ type: 'text', text: 'Make it.' }], given: '', maxTurns: 10, ...options,
    send: async (params) => {
      sent.push(JSON.parse(JSON.stringify(params)));
      const next = left.shift();
      if (next instanceof Error) throw next;
      return next;
    },
  });
  // The API refuses a history that changed, so each request begins with the one before.
  for (const [n, { messages }] of sent.entries()) if (n) assert.equal(JSON.stringify(messages.slice(0, sent[n - 1].messages.length)), JSON.stringify(sent[n - 1].messages));
  assert.equal(left.length, 0, 'every reply is used');
  /** What the program answered to reply `n`, from 0. */
  const answer = (n) => sent[n + 1].messages.at(-1).content;
  return { ...result, sent, answer, results: (n) => answer(n).map(({ content, is_error }) => (is_error ? content : JSON.parse(content))) };
}

test('a draft is checked, repaired and handed over', async () => {
  const broken = structuredClone(bookcase);
  broken.derived.gap.expr = '= (height - (shelves + 2) * 18) / (shelves + 1)';
  const fix = { ops: [set('/derived/gap/expr', bookcase.derived.gap.expr)] };
  const run = await play([use(['param_check', { doc: broken }]), use(['param_edit', fix]), use(['param_cases', {}], ['param_preview', { values: { width: mm(1200) } }]), say('A bookcase.')]);
  assert.deepEqual([run.ok, run.problems, run.message, run.turns], [true, [], 'A bookcase.', 4]);
  assert.deepEqual(run.draft, bookcase);
  assert.deepEqual(run.usage, { input: 40, cached: 20, output: 12 });
  assert.equal(run.results(0)[0].diagnostics[0].pointer, '/derived/gap/expr');
  const [edited] = run.results(1);
  assert.deepEqual([edited.check.ok, 'doc' in edited], [true, false]);
  const [cases, seen] = run.results(2);
  assert.deepEqual([cases.ok, seen.representations[0].bounds.max[0]], [true, 1200]);

  const [{ system, tools, model }] = run.sent;
  assert.match(model, /^claude-/);
  for (const part of ['# Authoring ifcx-param definitions', '# From an image to an ifcx-param definition', '# This host']) assert.ok(system.includes(part), part);
  assert.equal(tools.length, 9);
  for (const { name, input_schema: { properties, required = [] } } of tools) {
    assert.ok(!required.includes('doc'), name);
    assert.equal('doc' in properties, !['param_examples', 'param_explain'].includes(name), name);
  }
});

test('the program checks the draft itself before it takes it', async () => {
  const invented = structuredClone(bookcase);
  Object.assign(invented, { manufacturer: 'Acme', flex: [] });
  const remove = (path) => ({ op: 'remove', path });
  const run = await play([
    say('Which size?'), use(['param_check', { doc: invented }]), say('Done.'),
    use(['param_edit', { ops: [remove('/manufacturer'), set('/flex', [{ values: {}, expect: { checks: { shelvesFit: 'fail' } } }])] }]), say('Done.'),
    use(['param_edit', { ops: [set('/flex', bookcase.flex)] }]), say('Done now.'),
  ]);
  assert.match(run.answer(0), /There is no draft/);
  assert.match(run.answer(2), /manufacturer holds "Acme", which the person did not give/);
  assert.match(run.answer(2), /no flex cases/);
  assert.match(run.answer(4), /param_cases: .*shelvesFit/);
  assert.deepEqual([run.ok, run.message], [true, 'Done now.']);
  assert.deepEqual(run.draft, bookcase);
});

test('facts come from the person, and the kernel has the last word on the solids', () => {
  const oak = structuredClone(bookcase);
  oak.inputs.oak = { type: 'material', default: { uri: 'https://example.org/oak' } };
  oak.representations[0].ops = [{ ...oak.representations[0].ops[3], material: '= oak' }];
  assert.match(review(oak, { given: 'In oak.' }).join(), /\/inputs\/oak\/default\/uri/);
  assert.deepEqual(review(oak, { given: 'In https://example.org/oak, please.' }), []);
  assert.match(review(oak, { given: 'In https://example.org/oak-veneer.' }).join(), /did not give/);
  const linked = { ...bookcase, description: { en: 'See https://acme.example/shelf.' }, manufacturer: 'Acme' };
  assert.equal(review(linked, { given: 'By Acmeville.' }).filter((p) => /did not give/.test(p)).length, 2);
  assert.deepEqual(review(linked, { given: 'By Acme (https://acme.example/shelf).' }), []);
  const unset = structuredClone(oak);
  unset.inputs.oak = { type: 'material', optional: true };
  assert.match(review(unset).join(), /no geometry/);
  // The same input is fine when only a solid that needs it reads it.
  const [board] = oak.representations[0].ops;
  unset.inputs.steel = { type: 'material', default: { uri: 'https://example.org/steel' } };
  unset.representations[0].ops = [{ ...board, id: 'board', material: '= steel' }, { ...board, id: 'door', when: '= isSet(oak)' }];
  assert.deepEqual(review(unset, { given: 'https://example.org/steel' }), []);

  // Two round holes that the evaluator takes and the kernel does not.
  const hole = (id, x, y, radius, from, depth) => ({ id, op: 'extrude', at: { origin: [`= ${x} in`, `= ${y} in`, `= ${from} in`] }, profile: { op: 'circle', radius: `= ${radius} in` }, depth: `= ${depth} in` });
  const holed = { ...bookcase, representations: [{ identifier: 'Body', ops: [
    { id: 'slab', op: 'block', x: ['= 0 in', '= 20 in'], y: ['= 0 in', '= 10 in'], z: ['= 0 in', '= 4 in'] },
    hole('one', 6, 4, 1, 2, 2.04), hole('two', 9, 3, 3, 1, 3.04), { id: 'cut', op: 'difference', of: ['slab', 'one', 'two'] }] }] };
  assert.match(review(holed)[0] ?? 'none', /kernel cannot build/);
  const empty = { ...bookcase, representations: [{ identifier: 'Body', ops: [{ ...bookcase.representations[0].ops[3], when: '= width > 5000 mm' }] }] };
  assert.match(review(empty).join(), /no solid|cannot build/);
  // The same at a size that only a flex case has.
  const wide = { ...empty, flex: [{ values: { width: mm(1200) }, expect: { checks: { shelvesFit: 'pass' } } }], representations: [{ identifier: 'Body', ops: [{ ...bookcase.representations[0].ops[3], when: '= width < 1000 mm' }] }] };
  const atWide = review(wide).join();
  assert.match(atWide, /1200/);
  assert.doesNotMatch(atWide, /at \{\}/);

  assert.match(review(bookcase, { seconds: 0.001 }).join(), /did not build the solids within/);
  assert.match(review(bookcase, { id: 'example.org/other' }).join(), /The id is .* has to be "example.org\/other"/);
  const { flex, ...bare } = bookcase;
  assert.match(review(bare).join(), /no flex cases/);
  assert.deepEqual(review(bare, { bare: true }), []);
});

test('a run that does not finish keeps its draft and says why', async () => {
  const half = structuredClone(bookcase);
  half.derived.gap.expr = '= height - 18';
  const start = use(['param_check', { doc: half }]);
  const limit = await play([start, use(['param_cases', {}])], { maxTurns: 2 });
  assert.match(limit.problems[0], /not done after 2 turns/);
  assert.match(limit.problems[1], /param_check: .*derived\/gap/);

  const edit = { type: 'tool_use', id: 'toolu_cut', name: 'param_edit', input: { ops: [{ op: 'remove', path: '/inputs' }] } };
  const cut = await play([start, reply('max_tokens', [edit])]);
  assert.match(cut.problems[0], /stopped early: max_tokens/);
  const refused = await play([start, reply('refusal', [])]);
  assert.match(refused.problems[0], /refusal/);
  const lost = await play([start, new Error('529 overloaded')]);
  assert.match(lost.problems[0], /529 overloaded/);
  for (const run of [limit, cut, refused, lost]) assert.deepEqual([run.ok, run.draft], [false, half]);

  const none = await play([new Error('401')]);
  assert.deepEqual([none.ok, none.draft, none.turns], [false, undefined, 0]);
});

test('calls that are wrong get an answer, and change nothing', async () => {
  const run = await play([
    use(['param_edit', { ops: [] }]), use(['param_check', { doc: bookcase }]),
    use(['param_save', {}], ['param_edit', { ops: 'x' }], ['param_edit', { ops: [{ op: 'remove', path: '/nowhere' }] }], ['param_flex', null]),
    use(['param_check', { doc: '{' }], ['param_preview', { doc: { kind: 'definition' } }]), say('Done.'),
  ]);
  assert.match(run.results(0)[0].problems[0].message, /no draft yet/);
  const [unknown, ...others] = run.results(2);
  assert.match(unknown, /no tool param_save/);
  for (const result of [...others, ...run.results(3)]) assert.equal(result.ok, false);
  assert.deepEqual([run.ok, run.draft], [true, bookcase]);
});

test('a change touches only what it names', async () => {
  const before = structuredClone(bookcase);
  const run = await play([
    use(['param_check', { doc: { ...bookcase, inputs: {} } }], ['param_edit', { ops: [set('', {})] }]),
    use(['param_edit', { ops: [set('/inputs/shelves/default', 5)] }]), say('Five shelves.'),
  ], { original: bookcase });
  for (const { ok, problems } of run.results(0)) assert.deepEqual([ok, problems.length], [false, 1]);
  assert.ok(run.sent[0].tools.every(({ input_schema }) => !('doc' in input_schema.properties)));
  assert.equal(run.ok, true);
  assert.deepEqual(changes(bookcase, run.draft), ['/inputs/shelves/default']);
  assert.deepEqual(bookcase, before, 'the definition that was given stays as it is');
  assert.deepEqual(changes({ a: [1, 2], 'b/c': { d: 1 } }, { a: [1], 'b/c': { d: 2 }, e: 0 }), ['/a', '/b~1c/d', '/e']);
});

test('a change that did nothing, or can never pass, is no success', async () => {
  const idle = await play([say('Done.')], { original: bookcase });
  assert.deepEqual([idle.ok, idle.draft, idle.problems], [false, undefined, ['The model changed nothing.']]);

  for (const path of ['../../reference/duct-valve.json', '../../docs/examples/stair.json']) {
    const original = JSON.parse(readFileSync(new URL(path, import.meta.url), 'utf8'));
    const run = await play([], { original });
    assert.deepEqual([run.ok, run.turns, run.draft], [false, 0, undefined], path);
    assert.match(run.problems[0], /cannot be refined here/, path);
  }

  const renamed = await play([use(['param_edit', { ops: [set('/id', 'example.org/other')] }]), say('Done.')], { original: bookcase, maxTurns: 2 });
  assert.match(renamed.problems.join(), /The id is/);

  const linked = { ...bookcase, manufacturer: 'Acme' };
  delete linked.flex;
  const five = await play([use(['param_edit', { ops: [set('/inputs/shelves/default', 5)] }]), say('Five.')], { original: linked });
  assert.deepEqual([five.ok, five.problems], [true, []], 'what the original has is no fault of the change');
});

test('drafts of any shape are kept or refused, and each goes to keep', async () => {
  const kept = [];
  const deep = JSON.parse(`${'{"a":'.repeat(4000)}1${'}'.repeat(4000)}`);
  const odd = { ...bookcase, inputs: { ...bookcase.inputs, width: null } };
  const { inputs, ...without } = bookcase;
  const run = await play([
    use(['param_check', { doc: bookcase }]), use(['param_check', { doc: deep }]), use(['param_check', { doc: [] }]),
    use(['param_check', { doc: without }]), say('Done.'), use(['param_check', { doc: odd }]), say('Done.'),
  ], { maxTurns: 7, keep: (draft) => { JSON.stringify(draft); kept.push(draft); } });
  assert.equal(run.ok, false);
  assert.deepEqual(run.draft, odd);
  assert.deepEqual(kept.at(0), bookcase);
  assert.deepEqual(kept.at(-1), odd);
  assert.ok(guesses(odd).length);

  const full = await play([use(['param_check', { doc: bookcase }]), new Error('gone')], { keep: () => { throw new Error('ENOSPC'); } });
  assert.match(full.answer(0)[0].content, /ENOSPC/);
  assert.equal(full.draft, undefined, 'a draft that was not saved is not held');
  const nested = await play([use(['param_check', { doc: deep }]), say('Done.')], { maxTurns: 2 });
  assert.match(nested.problems.join(), /cannot be checked/);

  const clean = await play([use(['param_check', { doc: bookcase }])], { maxTurns: 1 });
  assert.deepEqual([clean.ok, clean.problems.at(-1)], [false, 'The draft itself passes every check.']);
});

test('the guessed sizes', () => {
  const found = guesses(bookcase);
  assert.deepEqual(found.map(({ id }) => id), ['width', 'height', 'depth', 'thickness', 'shelves', 'backThickness']);
  assert.deepEqual([found[0], found.at(-1).value], [{ id: 'width', value: '900 mm', guess: 'usual for a bookshelf' }, '= 6 mm']);
  const canonical = { inputs: {}, derived: { gap: { expr: { op: 'sub' }, description: { en: 'Guessed: by eye' } } } };
  assert.deepEqual(guesses(canonical), [{ id: 'gap', value: 'an expression', guess: 'by eye' }]);
});

/** One reply as the API streams it. */
function streamed({ stop_reason, content, usage }, model) {
  const { output_tokens, ...input } = usage;
  const events = [{ type: 'message_start', message: { id: 'msg_1', type: 'message', role: 'assistant', model, content: [], stop_reason: null, stop_sequence: null, usage: { ...input, output_tokens: 0 } } }];
  for (const [index, block] of content.entries()) {
    const [empty, delta] = block.type === 'text'
      ? [{ ...block, text: '' }, { type: 'text_delta', text: block.text }]
      : [{ ...block, input: {} }, { type: 'input_json_delta', partial_json: JSON.stringify(block.input) }];
    events.push({ type: 'content_block_start', index, content_block: empty }, { type: 'content_block_delta', index, delta }, { type: 'content_block_stop', index });
  }
  events.push({ type: 'message_delta', delta: { stop_reason, stop_sequence: null }, usage: { output_tokens } }, { type: 'message_stop' });
  return events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join('');
}

test('the commands', async () => {
  const KEY = 'sk-ant-test-0123456789';
  const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC', 'base64');
  const requests = [];
  let replies = [];
  let hung;
  const server = createServer(async (request, response) => {
    let text = '';
    for await (const chunk of request) text += chunk;
    const body = JSON.parse(text);
    requests.push({ url: request.url, headers: request.headers, body });
    const next = replies.shift();
    if (!next) { response.writeHead(400, { 'content-type': 'application/json' }); response.end('{"type":"error","error":{"type":"invalid_request_error","message":"no more replies"}}'); return; }
    if (next === 'hang') { hung(); return; }
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    response.end(streamed(next, body.model));
  });
  await new Promise((done) => { server.listen(0, '127.0.0.1', done); });
  const cwd = mkdtempSync(join(tmpdir(), 'famfab-'));
  const cli = fileURLToPath(new URL('../bin/famfab.js', import.meta.url));
  const read = (name) => JSON.parse(readFileSync(join(cwd, name), 'utf8'));
  let output = '';
  const run = (args, script = [], env = {}, started = () => {}) => new Promise((done) => {
    replies = script;
    const child = spawn(process.execPath, [cli, ...args], { cwd, env: { ...process.env, ANTHROPIC_BASE_URL: `http://127.0.0.1:${server.address().port}`, ANTHROPIC_API_KEY: KEY, ANTHROPIC_AUTH_TOKEN: 'other', ...env } });
    started(child);
    let text = '';
    for (const stream of [child.stdout, child.stderr]) stream.on('data', (chunk) => { text += chunk; });
    child.on('close', (status) => { output += text; done({ status, text }); });
  });
  try {
    writeFileSync(join(cwd, 'photo.png'), PNG);
    const hall = { ...bookcase, id: 'example.org/famfab/hall-bookcase' };
    const made = await run(['generate', '--image', 'photo.png', '--name', 'Hall bookcase', '--notes', 'Four shelves', '--detail', 'quick', '--model', 'claude-test'], [use(['param_check', { doc: hall }]), say('A bookcase.\u001b[2J')]);
    assert.equal(made.status, 0, made.text);
    assert.match(made.text, /A bookcase\. \[2J/);
    assert.match(made.text, /- width \(900 mm\): usual for a bookshelf/);
    clean(read('hall-bookcase.definition.json'));
    assert.ok(!existsSync(join(cwd, 'hall-bookcase.draft.json')), 'no draft stays after a success');
    const report = read('hall-bookcase.report.json');
    assert.deepEqual([report.ok, report.model, report.turns, report.guessed.length], [true, 'claude-test', 2, 6]);

    const [{ url, headers, body }] = requests;
    assert.deepEqual([url, headers.authorization, body.model, body.stream], ['/v1/messages', `Bearer ${KEY}`, 'claude-test', true]);
    const [image, text] = body.messages[0].content;
    assert.deepEqual(image.source, { type: 'base64', media_type: 'image/png', data: PNG.toString('base64') });
    for (const part of ['quick', 'Hall bookcase', 'Four shelves', 'example.org/famfab/hall-bookcase']) assert.ok(text.text.includes(part), part);

    const sent = requests.length;
    writeFileSync(join(cwd, 'a.draft.json'), JSON.stringify(hall));
    const again = await run(['generate', '--image', 'photo.png', '--name', 'Hall bookcase']);
    assert.match(again.text, /exists: name the output with -o/);
    for (const [args, env, message] of [
      [['generate', '--image', 'hall-bookcase.report.json'], {}, /no PNG/], [['generate', '--image', 'photo.png'], { ANTHROPIC_API_KEY: '' }, /ANTHROPIC_API_KEY is not set/],
      [['generate', '--image', 'photo.png', '--detail', 'most'], {}, /--detail is one of/], [['generate', '--image', 'photo.png', '--max-turns', '0'], {}, /whole number/],
      [['generate', '--image', 'photo.png', '-o', 'photo.png'], {}, /would replace/], [['generate', '--image', 'photo.png', '-o', 'no/x.json'], {}, /ENOENT/],
      [['generate', '--image', 'photo.png', '-o', `${'x'.repeat(300)}.json`], {}, /ENAMETOOLONG/], [['generate', '--image', 'photo.png', '-o', '.'], {}, /EISDIR|EACCES|EPERM/],
      [['refine', 'a.draft.json', 'x', '-o', 'a.json'], {}, /would replace/],
      [['refine', 'hall-bookcase.report.json', 'x'], {}, /no ifcx-param definition/], [['refine', 'hall-bookcase.definition.json'], {}, /famfab refine/],
    ]) {
      const wrong = await run(args, [], env);
      assert.deepEqual([wrong.status, message.test(wrong.text)], [2, true], wrong.text);
    }
    assert.equal(requests.length, sent, 'none of these asked the model');

    const five = use(['param_edit', { ops: [set('/inputs/shelves/default', 5)] }]);
    const changed = await run(['refine', 'hall-bookcase.definition.json', 'Five shelves'], [five, say('Five shelves.')]);
    assert.equal(changed.status, 0, changed.text);
    assert.equal(read('hall-bookcase.definition.json').inputs.shelves.default, 4);
    assert.equal(read('hall-bookcase.refined.definition.json').inputs.shelves.default, 5);
    assert.deepEqual(read('hall-bookcase.refined.report.json').changed, ['/inputs/shelves/default']);
    assert.ok(requests.at(-1).body.messages[0].content.every(({ type }) => type === 'text'));
    const inPlace = await run(['refine', 'hall-bookcase.refined.definition.json', 'Six', '--image', 'photo.png', '-o', 'hall-bookcase.refined.definition.json'], [use(['param_edit', { ops: [set('/inputs/shelves/default', 6)] }]), say('Six.')]);
    assert.equal(inPlace.status, 0, inPlace.text);
    assert.equal(requests.at(-1).body.messages[0].content[0].type, 'image');
    assert.equal(read('hall-bookcase.refined.definition.json').inputs.shelves.default, 6);

    const failed = await run(['refine', 'hall-bookcase.definition.json', 'Five shelves', '-o', 'bad.json'], [use(['param_edit', { ops: [set('/derived/gap/expr', '= 1')] }])]);
    assert.equal(failed.status, 1, failed.text);
    assert.ok(!existsSync(join(cwd, 'bad.json')));
    assert.equal(read('bad.draft.json').derived.gap.expr, '= 1');
    assert.match(read('bad.report.json').problems.join(), /no more replies.*param_check/);
    assert.equal((await run(['generate', '--image', 'photo.png', '-o', 'none.json'])).status, 2);

    const stopped = await new Promise((done) => {
      let child;
      hung = () => child.kill('SIGINT');
      run(['generate', '--image', 'photo.png', '-o', 'stop.json'], [use(['param_check', { doc: hall }]), 'hang'], {}, (c) => { child = c; }).then(done);
    });
    assert.notEqual(stopped.status, 0);
    assert.deepEqual(read('stop.draft.json'), hall, 'an interrupt leaves the draft');

    assert.ok(!output.includes('\u001b'));
    assert.ok(!output.includes(KEY));
    for (const name of readdirSync(cwd)) assert.ok(!readFileSync(join(cwd, name), 'latin1').includes(KEY), name);
  } finally {
    server.close();
    rmSync(cwd, { recursive: true });
  }
});
