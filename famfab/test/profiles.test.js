/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { convert } from '../src/convert.js';
import { at, circle, clean, compareAll, extrusion, family, onPlanes, rectangle } from './helpers.js';

test('each profile on each plane', () => {
  for (const profile of [
    rectangle('Wall', 1, 'Size / 2', 4), circle('Size / 3', -4, 'Wall'),
    { shape: 'l_shape', origin: at(1, 'Wall'), overall_width: 'Size / 2', overall_height: 7, horizontal_leg_thickness: 'Wall', vertical_leg_thickness: 1.5 },
    { shape: 'custom', vertices: [at(2, 1), at('Size', 2), at('Size / 2', 5), at(3, 9)] },
  ]) onPlanes(extrusion(profile, 1, 'Wall + 4')).forEach(compareAll);
});

test('bounds given the wrong way round, other units, and planes by any case', () => {
  compareAll(family([extrusion(rectangle(9, 1, '-Size / 4', 4), 5, 1, { sketch_plane: 'y' })]));
  compareAll(family([extrusion(circle(9, 1, 2), 5, 1, { sketch_plane: 'x' })], { units: 'millimeters' }));
  // The order changes between the sizes that are tried.
  const { definition } = convert(family([extrusion(rectangle(0, 0, 4, 4), 22, 'Size')]));
  assert.match(JSON.stringify(definition.representations), /min\(.*max\(/);
  clean(definition);
});
