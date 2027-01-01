/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

/** The kernel of the preview in a thread of its own, which the server can end when many cuts take too long. */

import { parentPort } from 'node:worker_threads';
import { bake, call, withDefaults } from './engine.js';
import { exportDefinition } from './export.js';

const textOf = (text) => (typeof text === 'string' ? text : text?.en ?? Object.values(text ?? {})[0]);

const CALLS = {
  export: exportDefinition,
  /** The solids of `doc` with `values`, or why there are none, and what its checks say. */
  solids(doc, values) {
    const { ok, checks = {}, diagnostics, unsupported, problems } = call('param_flex', { doc, values });
    const said = Object.entries(checks).filter(([, result]) => result === 'fail').map(([id]) => textOf(doc.checks?.[id]?.message) ?? id);
    if (!ok) {
      const [first] = [...(diagnostics ?? []), ...(unsupported ?? []), ...(problems ?? [])];
      return { ok, message: said.join(' ') || `There are no solids at these sizes: ${[first?.message, first?.hint].filter(Boolean).join('. ')}` };
    }
    try {
      return { ok, warnings: said, meshes: bake(withDefaults(doc, values)).map(({ positions, indices }) => ({ positions: [...positions], indices: [...indices] })) };
    } catch (error) {
      return { ok: false, message: `The kernel cannot build the solids: ${error.message}` };
    }
  },
};

parentPort.on('message', async ({ id, name, args }) => {
  try { parentPort.postMessage({ id, value: await CALLS[name](...args) }); } catch (error) { parentPort.postMessage({ id, error: error.message }); }
});
