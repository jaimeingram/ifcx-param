/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import { test } from 'node:test';
import { arc, circle, compareAll, line, onPlanes, rectangle, sweep } from './helpers.js';

test('sweeps', () => {
  const bar = rectangle(1, -0.5, 2, 1.5);
  const bend = [line([0, 0], [10, 0]), arc([10, 0], [14, 4], [10, 4]), line([14, 4], [14, 'Size'])];
  const s = Math.SQRT1_2;
  for (const geom of [
    sweep(bar, [line([0, 0], ['Size', 0]), line(['Size', 0], ['Size', 9]), line(['Size', 9], [30, 14])]),
    // A closed frame.
    sweep(bar, [line([0, 0], ['Size', 0]), line(['Size', 0], ['Size', 9]), line(['Size', 9], [0, 9]), line([0, 9], [0, 0])]),
    sweep(rectangle(1, -0.5, 2, 1), [arc(['Size', 0], [0, 'Size'], [0, 0])]),
    sweep(bar, bend), sweep(circle(0.5, 0.25, 1), bend),
    // Clockwise, half a turn, three quarters of one, and one that is no whole number of degrees.
    sweep(bar, [line([0, 0], [0, 8]), arc([0, 8], [12, 8], [6, 8])]),
    sweep(circle(1, 0.5, 1), [line([0, 0], [9, 0]), arc([9, 0], [4, 5], [9, 5])]),
    sweep(bar, [arc([5, 0], [3, 4], [0, 0])]),
    sweep(circle(0, 0, 1), [line([0, 0], ['Size * 3 / 5', 'Size * 4 / 5'])]),
    sweep(bar, [line([0, 0], [5, 5]), arc([5, 5], [5, 5 + 16 * s], [5 - 8 * s, 5 + 8 * s])]),
  ]) onPlanes(geom).forEach(compareAll);
});
