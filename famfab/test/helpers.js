/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import assert from 'node:assert/strict';
import { convert } from '../src/convert.js';
import { bake, call, withDefaults } from '../src/engine.js';
import { inMeshes, oracle } from './oracle.js';

export const MM = { inches: 25.4, feet: 304.8, millimeters: 1 };
export const UNIT = { inches: 'in', feet: 'ft', millimeters: 'mm' };

export const length = (name, value, more) => ({ name, type: 'length', instance_or_type: 'instance', default_value: value, group: 'Dimensions', ...more });
export const family = (geometry, more = {}) => ({
  metadata: { description: 'A test', schema_version: '0.1', category: 'Furniture' }, units: 'inches',
  reference_planes: [{ name: 'X', direction: 'x', offset: 'Size / 4' }, { name: 'Y', direction: 'y', offset: 'Size / 5' }, { name: 'Z', direction: 'z', offset: 3 }],
  parameters: [length('Size', 20), length('Wall', 2, { instance_or_type: 'type' })],
  geometry, ...more,
});
export const at = (u, v) => ({ u, v });
export const rectangle = (u, v, width, height) => ({ shape: 'rectangle', origin: at(u, v), width, height });
export const circle = (u, v, radius) => ({ shape: 'circle', center: at(u, v), radius });
export const element = (type, name, more) => ({ name, type, is_void: false, sketch_plane: 'Z', ...more });
export const extrusion = (profile, start, end, more) => element('extrusion', 'Solid', { profile, extrusion_start: start, extrusion_end: end, ...more });
export const blend = (bottom, top, from, to, more) => element('blend', 'Solid', { bottom_profile: bottom, top_profile: top, bottom_offset: from, top_offset: to, ...more });
export const line = (a, b) => ({ segment_type: 'line', start: at(...a), end: at(...b) });
export const arc = (a, b, c) => ({ segment_type: 'arc', start: at(...a), end: at(...b), center: at(...c) });
export const sweep = (profile, segments, more) => element('sweep', 'Solid', { profile, path: { segments }, ...more });

/** Sizes other than those the converter tries, by parameter name. */
export const SIZES = [{}, { Size: 33 }, { Size: 23.7, Wall: 1.25 }];
export const ids = { Size: 'size', Wall: 'wall' };

export function clean(definition) {
  const checked = call('param_check', { doc: definition });
  assert.deepEqual([checked.ok, checked.diagnostics], [true, []]);
  const cases = call('param_cases', { doc: definition });
  assert.ok(cases.ok && cases.summary.passed === cases.summary.cases && cases.summary.cases >= 3, JSON.stringify(cases.summary));
  // The checks do not run the kernel.
  bake(definition);
}

/** A repeatable random number in 0 to 1. */
export function random(seed) {
  let state = seed;
  return () => { state = (state * 48271) % 2147483647; return state / 2147483647; };
}

const made = new WeakMap();
/** The clean definition of a family, converted once for all its sizes. */
function converted(key, source) {
  if (!made.has(key)) {
    const { definition, report } = convert(source());
    assert.deepEqual(report.failed, []);
    clean(definition);
    made.set(key, definition);
  }
  return made.get(key);
}

/** The definition of one family at one size against the oracle: bounds of each solid, and points in the baked whole. */
export function compare(source, sizes, name = JSON.stringify(sizes), idOf = ids) {
  const mm = MM[source.units];
  const values = Object.fromEntries(Object.entries(sizes).map(([key, q]) => [idOf[key], { q: String(q), u: UNIT[source.units] }]));
  const [solids, voids] = [false, true].map((isVoid) => source.geometry.filter((g) => Boolean(g.is_void) === isVoid).map((g) => ({ g, o: oracle(source, g, sizes) })));
  const all = { min: [Infinity, Infinity, Infinity], max: [-Infinity, -Infinity, -Infinity] };
  for (const { g, o } of solids) {
    const definition = converted(g, () => ({ ...source, geometry: [g], constraints: [] }));
    const seen = call('param_preview', { doc: definition, values });
    assert.ok(seen.ok, JSON.stringify(seen.diagnostics));
    for (const [end, pick] of [['min', Math.min], ['max', Math.max]]) {
      for (const k of [0, 1, 2]) {
        const expected = o.points.reduce((m, p) => pick(m, p[k] * mm), end === 'min' ? Infinity : -Infinity);
        const actual = seen.representations[0].bounds[end][k];
        assert.ok(Math.abs(actual - expected) < 2e-3, `${g.name} ${name}: ${end} ${'xyz'[k]} is ${actual} mm and not ${expected}`);
        all[end][k] = pick(all[end][k], expected);
      }
    }
  }
  const definition = converted(source, () => source);
  const meshes = bake(withDefaults(definition, values));
  const inside = (p) => solids.some(({ o }) => o.inside(p)) && !voids.some(({ o }) => o.inside(p));
  const next = random(7);
  // A baked circle is a polygon and a cutter may run past a face, so points this near a surface say nothing.
  const skin = 0.01 * Math.max(...all.max.map((v, k) => v - all.min[k])) / mm;
  let [hits, misses] = [0, 0];
  for (let n = 0; n < 1500; n++) {
    const p = [0, 1, 2].map((k) => (all.min[k] + (all.max[k] - all.min[k]) * (next() * 1.1 - 0.05)) / mm);
    const expected = inside(p);
    if ([0, 1, 2].some((k) => [skin, -skin].some((d) => inside(p.map((x, j) => (j === k ? x + d : x))) !== expected))) continue;
    assert.equal(inMeshes(meshes, p.map((x) => x * mm / 1000)), expected, `${name}: the point ${p} should be ${expected ? 'in' : 'out'}`);
    if (expected) hits++; else misses++;
  }
  assert.ok(hits > 5 && misses > 5, `${name}: ${hits} points in and ${misses} out`);
}
export const compareAll = (source) => SIZES.forEach((sizes) => compare(source, sizes));
export const onPlanes = (geom) => ['X', 'Y', 'Z'].map((sketch_plane) => family([{ ...geom, sketch_plane }]));
export const failure = (geom, more) => convert(family([geom], more)).report.failed[0]?.reason;
