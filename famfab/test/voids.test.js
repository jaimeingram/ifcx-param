/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { convert } from '../src/convert.js';
import { bake, volume } from '../src/engine.js';
import { blend, circle, clean, compareAll, extrusion, family, line, rectangle, sweep } from './helpers.js';

test('voids that cut, touch and miss', () => {
  const slab = extrusion(rectangle(0, 0, 'Size', 10), 0, 'Wall');
  const hole = (profile, from, to) => extrusion(profile, from, to, { name: 'Hole', is_void: true });
  const cube = 25.4 ** 3;
  for (const [profile, from, to, expected, past] of [
    [rectangle(2, 2, 3, 4), 0, 'Wall', 400 - 24, 2], [rectangle(2, 2, 3, 4), 1, 'Wall', 400 - 12, 1], [rectangle(0, 2, 3, 4), 0, 1, 400 - 12, 2],
    [rectangle(2, 2, 3, 4), 'Wall', 9, 400, 0], [rectangle(40, 2, 3, 4), 0, 'Wall', 400, 0],
    // A notch in a corner of a round hole's box that the hole itself does not reach is no cut.
    [circle(5, 5, 2), 0, 'Wall', 400 - 2 * 4 * 16 * Math.sin(Math.PI / 16), 2],
  ]) {
    const source = family([slab, hole(profile, from, to)]);
    const { definition, report } = convert(source);
    clean(definition);
    const text = JSON.stringify(definition.representations);
    assert.ok(Math.abs(volume(bake(definition)) / cube - expected) < 1e-3, `${volume(bake(definition)) / cube} and not ${expected}`);
    assert.equal(text.match(/1 mm/g)?.length ?? 0, past + (profile.shape === 'circle' ? 1 : 0), text);
    assert.equal(text.includes('difference'), expected !== 400);
    assert.equal(report.notes.some((note) => note.includes('takes no volume')), expected === 400);
    compareAll(source);
  }
});

test('a void cuts only what it overlaps, not what its box overlaps', () => {
  const inCorner = extrusion(rectangle(0, 0, 1, 1), 0, 2, { name: 'Corner' });
  const slab = extrusion(rectangle(0, 0, 20, 10), -2, 0, { name: 'Slab' });
  const { definition } = convert(family([inCorner, slab, extrusion(circle(5, 5, 5), -1, 4, { name: 'Round', is_void: true })]));
  const differences = definition.representations[0].ops.filter((op) => op.op === 'difference');
  assert.deepEqual(differences.map((op) => op.id), ['slab']);
});

test('a void that is a blend and one that is a sweep', () => {
  const block = extrusion(rectangle(0, 0, 'Size', 16), 0, 8);
  compareAll(family([block, { ...blend(rectangle(4, 4, 8, 8), rectangle(6, 5, 3, 3), 1, 12), name: 'Funnel', is_void: true }]));
  compareAll(family([block, { ...sweep(circle(4, 0, 1.5), [line([5, -2], [5, 20])]), name: 'Bore', is_void: true }]));
});

const cubicInches = (definition) => volume(bake(definition)) / 25.4 ** 3;
const cutter = (name, profile, from, to) => extrusion(profile, from, to, { name, is_void: true });

test('voids that overlap each other', () => {
  const slab = extrusion(rectangle(0, 0, 20, 10), 0, 2);
  for (const [a, b, expected] of [
    [rectangle(2, 2, 3, 4), rectangle(4, 2, 3, 4), 400 - 40],
    // Two crossing slots.
    [rectangle(4, 0, 2, 10), rectangle(0, 4, 20, 2), 400 - 2 * (20 + 40 - 4)],
  ]) {
    const source = family([slab, cutter('One', a, 0, 2), cutter('Two', b, 0, 2)]);
    const { definition, report } = convert(source);
    assert.deepEqual(report.failed, []);
    clean(definition);
    assert.ok(Math.abs(cubicInches(definition) - expected) < 1e-3, `${cubicInches(definition)} and not ${expected}`);
    compareAll(source);
  }
});

test('round voids that the kernel takes only in one difference', () => {
  const source = family([extrusion(rectangle(0, 0, 20, 10), 0, 4), cutter('One', circle(6, 4, 1), 0, 2), cutter('Two', circle(9, 3, 3), 1, 3)]);
  assert.deepEqual(convert(source).report.failed, []);
  compareAll(source);
});

test('a solid that cannot be cut fails by name, and the rest converts', () => {
  const { definition, report } = convert(family([
    extrusion(circle(9, 5, 5), 0, 4, { name: 'Round' }), extrusion(rectangle(50, 0, 4, 4), 0, 4, { name: 'Block' }),
    { ...blend(rectangle(2, 2, 8, 6), rectangle(3, 3, 4, 3), 1, 2), name: 'Funnel', is_void: true },
  ]));
  clean(definition);
  bake(definition);
  for (const { element, reason } of report.failed) assert.deepEqual([element, /"Funnel"/.test(reason)], ['Round', true]);
  assert.ok(definition.representations[0].ops.some((op) => op.id === 'block'));
});

test('a solid that its voids remove is noted, and no other', () => {
  const geometry = [extrusion(rectangle(0, 0, 4, 4), 0, 1, { name: 'Gone' }), extrusion(rectangle(10, 0, 4, 4), 0, 1, { name: 'Kept' }), cutter('Big', rectangle(-1, -1, 9, 9), -1, 3), cutter('Small', rectangle(11, 1, 1, 1), 0, 1)];
  const { report } = convert(family(geometry));
  const gone = [...report.notes.filter((note) => note.includes('leave nothing')), ...report.failed.map((f) => f.element)].join();
  assert.match(gone, /Gone/);
  assert.doesNotMatch(gone, /Kept/);
});

test('ids made for a blend do not take those of other elements', () => {
  const { definition, report } = convert(family([{ ...blend(rectangle(0, 0, 8, 8), rectangle(2, 3, 3, 3), 0, 9), name: 'Leg' }, extrusion(rectangle(20, 0, 2, 2), 0, 1, { name: 'Leg Body' })]));
  assert.deepEqual(report.failed, []);
  clean(definition);
  const ids = definition.representations[0].ops.map((op) => op.id);
  assert.equal(new Set(ids).size, ids.length);
});
