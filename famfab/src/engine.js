/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

/** The evaluator with its authoring tools, and the geometry kernel, which only bakes. */

import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import * as evaluator from 'ifcx-param';
import { createTools } from 'ifcx-param/tools';
import * as kernel from '@ifc-lite/wasm/ifcx-param';

const require = createRequire(import.meta.url);
evaluator.initSync(readFileSync(require.resolve('ifcx-param/wasm')));
kernel.initSync({ module: readFileSync(require.resolve('@ifc-lite/wasm/ifcx-param_bg.wasm')) });

export { evaluator, kernel };
export const tools = createTools(evaluator);
const byName = new Map(tools.map((tool) => [tool.name, tool]));
export const call = (name, args) => byName.get(name).call(args);

/** `doc` with `values` as its defaults. */
export const withDefaults = (doc, values) => ({
  ...doc,
  inputs: Object.fromEntries(Object.entries(doc.inputs ?? {}).map(([id, input]) => [id, Object.hasOwn(values, id) ? { ...input, default: values[id] } : input])),
});

/** The meshes of `doc` at its defaults, `{ positions, indices }` with flat lists in metres. */
export function bake(doc) {
  const loaded = evaluator.load(doc);
  if (!loaded.ok) throw new Error((loaded.diagnostics[0] ?? loaded.unsupported[0]).message);
  const { canonical } = loaded.document;
  loaded.document.free();
  const { digest } = evaluator.digest(canonical);
  const file = new kernel.IfcxParamFile([canonical], []);
  try {
    // An occurrence has a key for each material input, an optional one too (spec/value-resolution.md). It changes no shape.
    const [domain, ...path] = doc.id.split('/');
    const key = `ifcxparam::value::${domain.split('.').reverse().join('.')}::${path.join('.')}::`;
    const materials = Object.entries(doc.inputs ?? {}).filter(([, input]) => input.type === 'material').map(([id]) => [key + id, { ref: 'material' }]);
    const node = { attributes: { 'ifcxparam::ref': { definition: `${doc.id}@${doc.version}`, digest }, ...Object.fromEntries(materials) }, inherits: {} };
    const baked = file.evaluate(digest, 'product', JSON.stringify({ product: node }), ['Body']);
    if (baked.status !== 'ok') throw new Error(baked.message);
    return baked.children.filter((child) => !child.invisible).map(({ mesh }) => mesh);
  } finally {
    file.free();
  }
}

/** The volume of baked meshes in mm³. Solids that overlap count twice. */
export function volume(meshes) {
  let sum = 0;
  for (const { positions: p, indices } of meshes) {
    for (let i = 0; i < indices.length; i += 3) {
      const [a, b, c] = [indices[i] * 3, indices[i + 1] * 3, indices[i + 2] * 3];
      sum += p[a] * (p[b + 1] * p[c + 2] - p[b + 2] * p[c + 1])
        - p[a + 1] * (p[b] * p[c + 2] - p[b + 2] * p[c])
        + p[a + 2] * (p[b] * p[c + 1] - p[b + 1] * p[c]);
    }
  }
  return sum / 6 * 1e9;
}
