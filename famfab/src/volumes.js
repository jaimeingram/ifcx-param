/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// A process of its own, which `review` can end: nothing stops a long bake from within. It reads a list of definitions
// and writes the volume of each at its defaults, or the error.
import { readFileSync } from 'node:fs';
import { bake, volume } from './engine.js';

console.log(JSON.stringify(JSON.parse(readFileSync(0, 'utf8')).map((doc) => {
  try { return { volume: volume(bake(doc)) }; } catch (error) { return { error: error.message }; }
})));
