/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { convert } from '../src/convert.js';
import { bake, volume } from '../src/engine.js';
import { blend, circle, compareAll, family, onPlanes, rectangle } from './helpers.js';

test('blends', () => {
  const box = rectangle(2, 3, 'Size / 2', 6);
  for (const geom of [
    blend(circle(5, 3, 'Wall + 2'), circle(5, 3, 1), 1, 'Size / 2'), blend(circle(5, 3, 3), circle(5, 3, 0), 1, 9), blend(circle(5, 3, 1), circle(5, 3, 3), 9, 1),
    blend(circle(5, 3, 2), circle(9, 'Size / 4', 2), 1, 9), blend(circle(5, 3, 2), circle(5, 8, 2), 9, 1),
    blend(box, box, 1, 9), blend(box, rectangle(4, 3, 3, 6), 1, 9), blend(box, rectangle(2, 4, 'Size / 2', 2), 1, 9),
    // Both ways, upside down, only shifted, and with one side upright.
    blend(box, rectangle(4, 4, 4, 2), 1, 'Size / 2'), blend(box, rectangle(1, 1, 'Size', 9), 9, 1), blend(box, rectangle(4, 5, 'Size / 2', 6), 1, 9),
    blend(box, rectangle(3, 3, 4, 4), 1, 9),
  ]) onPlanes(geom).forEach(compareAll);
  assert.match(convert(family([blend(circle(5, 3, 2), circle(9, 3, 2), 1, 9)])).report.notes.join(), /square to its axis/);
  // The prismoidal formula: a sixth of the height times the ends and four times the middle.
  const { definition } = convert(family([blend(rectangle(2, 3, 10, 6), rectangle(4, 4, 4, 2), 1, 10)]));
  assert.ok(Math.abs(volume(bake(definition)) / 25.4 ** 3 - 9 / 6 * (60 + 4 * 28 + 8)) < 1e-3);
});
