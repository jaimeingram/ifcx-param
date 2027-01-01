/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

/** A definition as a file with one placed product, after `website/src/engine/file.ts`. */

import { exportParametricIfcx } from '@ifc-lite/create';
import { uuidV5 } from '@ifc-lite/encoding';
import { applyParamDraftOps, ifcxParamEvaluator, IFCX_VERSION, stringifyIfcx } from '@ifc-lite/ifcx';
import { createLocalParamHost } from '@ifc-lite/param-runtime/local';
import { call, evaluator, kernel } from './engine.js';

export const FORMATS = { ifcx: 'IFCX', ifc4: 'IFC4', ifc4x3: 'IFC4X3' };

const CLASS_URI = 'https://identifier.buildingsmart.org/uri/buildingsmart/ifc/4.3/class/';
const ifcClass = (code) => ({ 'bsi::ifc::class': { code, uri: CLASS_URI + code } });
const STOREY = 'storey';
/** The namespace of the ids below. */
const PRODUCTS = '2f4b1c52-7f0e-4c39-8a53-9d1f6f0a7b64';
const textOf = (text) => (typeof text === 'string' ? text : text?.en ?? Object.values(text ?? {})[0]);

/** A project with one storey and the materials, for the product to stand in. */
const project = (id, materials, timestamp) => ({
  header: { id, ifcxVersion: IFCX_VERSION, dataVersion: '1.0.0', author: 'famfab', timestamp },
  imports: [], schemas: {},
  data: [
    { path: 'project', attributes: { ...ifcClass('IfcProject'), 'ifcxparam::bakeProfile': { representations: ['Body'] } }, children: { Site: 'site' } },
    { path: 'site', attributes: ifcClass('IfcSite'), children: { Building: 'building' } },
    { path: 'building', attributes: ifcClass('IfcBuilding'), children: { Level: STOREY } },
    { path: STOREY, attributes: ifcClass('IfcBuildingStorey') },
    ...materials.map(({ path, code, uri }) => ({ path, attributes: { 'bsi::ifc::material': { code, ...(uri && { uri }) } } })),
  ],
});

function merged(base, layer, schemas) {
  const nodes = new Map(base.data.map((node) => [node.path, node]));
  for (const node of layer) {
    const known = nodes.get(node.path);
    nodes.set(node.path, { ...known, ...node,
      ...((known?.attributes || node.attributes) && { attributes: { ...known?.attributes, ...node.attributes } }),
      ...((known?.children || node.children) && { children: { ...known?.children, ...node.children } }) });
  }
  return { ...base, schemas: { ...base.schemas, ...schemas }, data: [...nodes.values()] };
}

/**
 * The text of `doc` with `values`, or at its defaults, in `format`, a value of `FORMATS`, with the `issues` of the writer, each
 * `{ message, effect }`, and the `unnamed` material inputs, whose material has no URI. A type needs a manufacturer and a URI (`catalogField` in
 * spec/error-codes.md), so a definition without them is an error.
 */
export async function exportDefinition(doc, format, { values = {}, timestamp = new Date().toISOString() } = {}) {
  const missing = ['manufacturer', 'uri'].filter((member) => !doc?.[member]);
  if (missing.length) throw new Error(`The definition has no ${missing.join(' and no ')}, which a file needs: give ${missing.map((member) => `--${member}`).join(' and ')}`);
  const loaded = evaluator.load(doc);
  if (!loaded.ok) throw new Error((loaded.diagnostics[0] ?? loaded.unsupported[0]).message);
  const definition = JSON.parse(loaded.document.canonical);
  loaded.document.free();

  // A file stores SI numbers, and a derived value of each input is one.
  const unknown = Object.keys(values).find((id) => !Object.hasOwn(doc.inputs ?? {}, id));
  if (unknown !== undefined) throw new Error(`The definition has no input ${unknown}`);
  const derived = Object.fromEntries(Object.keys(values).map((id, n) => [`set${n}Value`, { type: doc.inputs[id].type, expr: doc.form === 'canonical' ? { op: 'ref', args: [id] } : `= ${id}` }]));
  const set = Object.keys(values).length ? call('param_flex', { doc: { ...doc, derived: { ...doc.derived, ...derived } }, values }) : { ok: true };
  if (!set.ok) throw new Error((set.diagnostics?.[0] ?? set.problems?.[0])?.message ?? 'The values do not evaluate');

  const materials = Object.entries(definition.inputs ?? {}).filter(([, { type }]) => type === 'material')
    .map(([input, { label, default: value }]) => ({ input, path: `material-${input}`, code: textOf(label) ?? input, uri: value?.uri }));
  const base = project(definition.id.replace(/[^a-z0-9]+/gi, '-'), materials, timestamp);
  const host = createLocalParamHost(kernel, evaluator);
  try {
    // The ids stay the same from one export to the next, so a model that holds the product can be updated.
    const [occurrence, type] = ['occurrence', 'type'].map((role) => uuidV5(PRODUCTS, `${definition.id}#${role}`));
    const placed = await applyParamDraftOps({ stack: [base] }, [{
      op: 'place', path: occurrence, storey: STOREY, definition, position: [0, 0, 0], name: textOf(definition.name) ?? definition.id,
      inputs: Object.fromEntries([...Object.keys(values).map((id, n) => [id, set.derived[`set${n}Value`]]), ...materials.map(({ input, path }) => [input, { ref: path }])]),
    }], host);
    const random = placed.applied[0]?.type;
    const file = merged(base, placed.layer, placed.schemas);
    // The writer gives a new type a random UUID, so nothing else in the file has the same text.
    const stable = random ? JSON.parse(JSON.stringify(file).replaceAll(random, type)) : file;
    const unnamed = materials.filter(({ uri }) => !uri).map(({ input }) => input);
    if (format === 'IFCX') return { text: stringifyIfcx(stable, true), issues: [], unnamed };
    const { content, issues } = await exportParametricIfcx([stable], { schema: format, evaluator: ifcxParamEvaluator({ load: evaluator.load }) });
    return { text: content, issues, unnamed };
  } finally {
    host.dispose();
  }
}
