/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { convert } from '../src/convert.js';
import { bake, call, volume } from '../src/engine.js';
import { Values } from '../src/expr.js';
import { at, arc, blend, circle, clean, compare, element, extrusion, failure, family, length, line, rectangle, sweep } from './helpers.js';

const CABINET = new URL('fixtures/example-cabinet.json', import.meta.url);
const cabinet = JSON.parse(readFileSync(CABINET, 'utf8'));

test('the example cabinet', () => {
  const { definition, report } = convert(cabinet, { name: 'example-cabinet' });
  clean(definition);
  assert.deepEqual(report.failed, []);
  assert.ok(!JSON.stringify(definition.representations).includes('difference'), 'the toe kick only touches the panels');
  assert.match(report.notes.join('\n'), /"Toe Kick Void" takes no volume/);
  assert.equal(definition.class, 'IfcFurniture');
  assert.equal(definition.inputs.materialThickness.scope, 'type');
  assert.deepEqual(definition.inputs.materialThickness.default, { q: '0.75', u: 'in' });
  assert.equal(definition.inputs.width.ui.group, 'Dimensions');
  assert.equal(definition.inputs.width.range, undefined);
  assert.ok(report.missingRanges.includes('width'));
  assert.equal(definition.flex.length, 3);
  const idOf = { Width: 'width', Height: 'height', Depth: 'depth', 'Material Thickness': 'materialThickness' };
  for (const sizes of [{}, { Width: 31, Height: 40, Depth: 20 }, { Width: 18, 'Material Thickness': 1 }]) compare(cabinet, sizes, JSON.stringify(sizes), idOf);
});

test('expressions', () => {
  const V = new Values('in', 25.4, 1);
  const names = { W: V.value('w', 3, 1, [24]), N: V.value('n', 3, 0, [4]), A: V.value('a', 3, 'angle', [30]), B: {} };
  for (const [source, text, value] of [
    ['W - 3', 'w - 3 in', 21], ['2 * W', '2 * w', 48], [0, '0 in', 0], [-0.5, '-0.5 in', -0.5], ['W - N', 'w - n * 1 in', 20], ['N * 10', 'n * 10 in', 40],
    ['(W - 4) / (N + 1)', '(w - 4 in) / (n + 1)', 4], ['W - (3 - 1)', 'w - (3 in - 1 in)', 22], ['-(W - 1)', '-(w - 1 in)', -23], ['W / 2 / 3', 'w / 2 / 3', 4],
    ['W / (2 * 3)', 'w / (2 * 3)', 4], ['W * W / W', 'w * w / w', 24], ['W / W', 'w / w * 1 in', 1], ['007 + .5', '7 in + 0.5 in', 7.5], [1e-7, '0.0000001 in', 1e-7],
  ]) assert.deepEqual([V.read(source, names).text, V.read(source, names).at[0]], [text, value], String(source));
  for (const [source, message] of [
    ['W * W', /power 2/], ['A', /an angle/], ['B + 1', /no number/], ['Foo', /no parameter/], ['W / 0', /divides by zero/], ['0 * (1 / 0)', /divides by zero/], ['W / (N - 4)', /divides by zero/], ['W +', /cannot be read/], ['W; 1', /cannot be read/],
    ['(W', /cannot be read/], ['', /missing/], [null, /missing/], ['('.repeat(99), /too deeply/], ['1+'.repeat(999), /longer/], ['constructor', /no parameter/],
  ]) assert.throws(() => V.read(source, names), message, String(source));
});

test('what has no exact equivalent fails by name, and the rest converts', () => {
  const corner = [line([0, 0], [9, 0]), line([9, 0], [9, 9])];
  for (const [geom, reason] of [
    [sweep(circle(0, 0, 1), corner), /corner after segment 1/], [sweep({ shape: 'custom', vertices: [at(0, 0), at(1, 0), at(0, 1)] }, corner), /no exact equivalent/],
    [sweep(rectangle(0, 0, 1, 1), [line([0, 0], [9, 0]), arc([9, 0], [14, 5], [14, 0])]), /corner after segment 1/],
    [sweep(rectangle(0, 0, 1, 1), [line([0, 0], [9, 0]), line([9, 0], [0, 0])]), /turns back/], [sweep(rectangle(0, 0, 1, 1), [line([0, 0], [9, 0]), line([8, 0], [9, 9])]), /does not start/],
    [sweep(rectangle(0, 0, 1, 1), [arc([5, 0], [0, 6], [0, 0])]), /one distance/], [sweep(rectangle(0, -6, 1, 1), [arc([5, 0], [0, 5], [0, 0])]), /past the center/],
    [blend(circle(5, 3, 2), circle(9, 3, 1), 1, 9), /radius and in center/], [blend(circle(5, 3, 2), rectangle(0, 0, 1, 1), 1, 9), /circle to rectangle/],
    [blend(rectangle(0, 0, 1, 1), rectangle(0, 0, 2, 2), 4, 4), /height/], [extrusion(rectangle(0, 0, 'Size - Size', 4), 0, 1), /zero or less/],
    [extrusion(rectangle(0, 0, 'Missing', 4), 0, 1), /Missing, which is no parameter/], [extrusion(rectangle(0, 0, 4, 4), 0, 1, { sketch_plane: 'Nowhere' }), /not in the family/],
    [sweep(circle(0, 0, 1), []), /no segments/], [sweep(rectangle(0, 0, 1, 1), []), /no segments/],
    // The inside of this frame would turn inside out.
    [sweep(rectangle(0, -5, 1, 1), [line([0, 0], [4, 0]), line([4, 0], [4, 4]), line([4, 4], [0, 4]), line([0, 4], [0, 0])]), /leaves room for/],
    [blend(rectangle(0, 0, 4, 4), rectangle(2, 2, 0, 0), 0, 5), /zero or less/],
    [extrusion(rectangle(0, 0, 4, 4), 0, 1, { is_void: 'false' }), /is_void/],
    [extrusion({ shape: 'star' }, 0, 1), /star/], [extrusion(undefined, 0, 1), /schema requires/],
    [extrusion({ shape: 'custom', vertices: [at(0, 0), at(5, 5), at(5, 0), at(0, 5)] }, 0, 1), /./], [element('loft', 'Solid'), /loft/],
  ]) assert.match(failure(geom) ?? 'none', reason);

  const { definition, report } = convert(family([extrusion(rectangle(0, 0, 4, 4), 0, 1, { name: 'Good' }), sweep(circle(0, 0, 1), corner, { name: 'Bad' })]));
  clean(definition);
  assert.deepEqual(report.failed.map((f) => f.element), ['Bad']);
  assert.deepEqual(definition.representations[0].ops.map((op) => op.id), ['good']);
});

test('names, parameter types and constraints', () => {
  const typed = (name, type, default_value) => ({ name, type, instance_or_type: 'type', default_value, group: 'Other' });
  const source = family([extrusion(rectangle(0, 0, 'Size', 'Count * 2'), 0, 1, { name: 'true' }), extrusion(rectangle(0, 0, 4, 4), 5, 6, { name: 'Shelf-1' }), extrusion(rectangle(0, 0, 4, 4), 8, 9, { name: 'Shelf 1' })], {
    parameters: [length('Size', 20), length('size', 3), typed('True', 'yes_no', 1), typed('Handedness', 'text', 'left'), typed('Count', 'integer', 3), typed('Ratio', 'number', 0.5), typed('Tilt', 'angle', 15), typed('Finish', 'material', 'Oak')],
    reference_planes: [{ name: 'Z', direction: 'z', offset: 0, is_reference: 'Strong' }, { name: 'Size', direction: 'x', offset: 'Size' }],
    constraints: [{ description: '', type: 'alignment', geometry: 'true', reference_plane: 'z' }, { description: '', type: 'lock', geometry: 'Shelf 1', reference_plane: 'Z' }],
    metadata: { name: 'Odd Names!', description: 'A test', schema_version: '0.1', category: 'Doors', prompt: 'A door' }, _TODO: ['More'],
  });
  const { definition, report } = convert(source);
  clean(definition);
  assert.deepEqual(Object.entries(definition.inputs).map(([id, { type }]) => [id, type]), [
    ['size', 'length'], ['size2', 'length'], ['true2', 'boolean'], ['handedness2', 'string'], ['count', 'integer'], ['ratio', 'dimensionless'], ['tilt', 'angle']]);
  assert.equal(definition.inputs.true2.default, true);
  assert.ok(definition.derived.sizePlane);
  assert.equal(definition.id, 'example.org/famfab/odd-names');
  assert.equal(definition.class, 'IfcDoor');
  const lost = report.notCarriedOver.map(({ what }) => what);
  for (const what of [/"Finish"/, /is_reference/, /prompt/, /_TODO/, /lock of "Shelf 1"/]) assert.ok(lost.some((l) => what.test(l)), String(what));
  assert.ok(!lost.some((l) => l.startsWith('alignment')));
  assert.ok(!JSON.stringify(definition).includes('A door'));
});

test('what is ambiguous, doubled or broken is reported', () => {
  const noted = (geometry, more) => convert(family(geometry, more)).report.notes.join('\n');
  const count = { name: 'Count', type: 'integer', instance_or_type: 'type', default_value: 3, group: 'Other' };
  const box = (width) => extrusion(rectangle(0, 0, width, 4), 0, 1);
  assert.match(noted([box('Count * 2')], { parameters: [count] , reference_planes: [{ name: 'Z', direction: 'z', offset: 0 }] }), /"Solid": "Count \* 2" gives a number/);
  assert.doesNotMatch(noted([box('Size - 3')]), /gives a number/);

  const twice = convert(family([box(4)], { reference_planes: [{ name: 'Z', direction: 'z', offset: 1 }, { name: 'z', direction: 'z', offset: 7 }] }));
  assert.match(twice.report.notes.join('\n'), /"z" is declared twice/);
  assert.equal(call('param_preview', { doc: twice.definition }).representations[0].bounds.min[2], 25.4);

  const offset = family([box(4)]);
  offset.metadata.origin_offset = { x: 0, y: 'Missing', z: 0 };
  assert.throws(() => convert(offset), /The y of origin_offset: .*Missing/);
  assert.throws(() => convert(family(Array(1001).fill(box(4)))), /more than 1000 elements/);
});

test('a constraint is held by a face, not by a bound', () => {
  const held = (profile, offset) => !convert(family([extrusion(profile, 0, 1)], {
    reference_planes: [{ name: 'Z', direction: 'z', offset: 0 }, { name: 'P', direction: 'x', offset }],
    constraints: [{ description: '', type: 'alignment', geometry: 'Solid', reference_plane: 'P' }],
  })).report.notCarriedOver.some(({ what }) => what.startsWith('alignment'));
  const ell = { shape: 'custom', vertices: [at(0, 0), at(9, 0), at(9, 2), at(3, 2), at(3, 8), at(0, 8)] };
  assert.deepEqual([held(ell, 3), held(ell, 9), held(ell, 4)], [true, true, false]);
  assert.equal(held(circle(5, 5, 2), 3), false);
});

test('materials come from the caller or not at all', () => {
  const uri = 'https://example.org/oak';
  const geometry = [extrusion(rectangle(0, 0, 9, 9), 0, 3, { subcategory: 'Top' }), extrusion(rectangle(0, 0, 9, 9), 5, 6, { name: 'Foot' }), extrusion(circle(4, 4, 2), 0, 3, { name: 'Hole', is_void: true })];
  const bare = convert(family(geometry));
  assert.ok(!/material|"part"/.test(JSON.stringify(bare.definition)));
  const { definition } = convert(family(geometry), { materials: { Top: uri, '*': `${uri}2` } });
  clean(definition);
  assert.deepEqual(definition.representations[0].ops.filter((op) => op.part).map((op) => [op.id, op.part, op.material]), [['solid', 'Top', '= top'], ['foot', 'Body', '= material']]);
  assert.equal(Object.keys(call('param_preview', { doc: definition }).representations[0].partition).length, 2);
  assert.throws(() => convert(family(geometry), { materials: { Top: uri } }), /\* has none/);
  assert.throws(() => convert(family(geometry), { materials: { '*': uri, Tpo: uri } }), /names no subcategory/);
  assert.throws(() => convert(family(geometry), { materials: { '*': 'oak' } }), /no https URI/);
});

test('origin_offset and undeclared template planes', () => {
  const source = family([extrusion(rectangle(0, 0, 4, 5), 0, 6, { sketch_plane: 'Ref. Level' }), extrusion(rectangle(1, 1, 1, 1), 2, 6, { sketch_plane: 'Ref. Level', name: 'Hole', is_void: true })]);
  source.metadata.origin_offset = { x: 1, y: 'Size / 4', z: 0 };
  const { definition } = convert(source);
  clean(definition);
  const { bounds } = call('param_preview', { doc: definition }).representations[0];
  assert.deepEqual([bounds.min, bounds.max].map((p) => p.map((v) => v / 25.4)).flat().map((v) => Number(v.toFixed(9))), [-1, -5, 0, 3, 0, 6]);
  assert.ok(Math.abs(volume(bake(definition)) / 25.4 ** 3 - 116) < 1e-3);
});

test('a family that is none', () => {
  for (const [change, message] of [[{ units: 'cubits' }, /units/], [{ metadata: { schema_version: '0.2' } }, /schema_version/], [{ geometry: {} }, /geometry/], [{ constraints: [null] }, /constraints/]]) {
    assert.throws(() => convert({ ...cabinet, ...change }), message);
  }
  assert.throws(() => convert(null), /metadata/);
  assert.throws(() => convert(family([], { parameters: [length('A', 'wide')] })), /"A" is "wide"/);
});

test('the command', () => {
  const cli = fileURLToPath(new URL('../bin/famfab.js', import.meta.url));
  const cwd = mkdtempSync(join(tmpdir(), 'famfab-'));
  const save = (name, value) => writeFileSync(join(cwd, name), JSON.stringify(value));
  const read = (name) => JSON.parse(readFileSync(join(cwd, name), 'utf8'));
  const run = (...args) => spawnSync(process.execPath, [cli, ...args], { cwd, encoding: 'utf8' });
  try {
    execFileSync(process.execPath, [cli, 'import', fileURLToPath(CABINET)], { cwd });
    clean(read('example-cabinet.definition.json'));
    assert.deepEqual(read('example-cabinet.report.json').failed, []);
    const bad = element('loft', 'Bad');
    save('some.json', family([extrusion(rectangle(0, 0, 4, 4), 0, 1), bad]));
    assert.equal(run('import', 'some.json', '-o', 'out.json').status, 1);
    clean(read('out.json'));
    save('none.json', family([bad]));
    const none = run('import', 'none.json');
    assert.equal(none.status, 2);
    assert.match(none.stderr, /Bad: .*loft/);
    assert.throws(() => read('none.definition.json'));
    assert.match(run('import', 'some.json', '-o', 'some.json').stderr, /would replace/);
    assert.match(run('import').stderr, /famfab import/);
  } finally {
    rmSync(cwd, { recursive: true });
  }
});
