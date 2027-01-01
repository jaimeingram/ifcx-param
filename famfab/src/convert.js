/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

/** A FamFab family (schema 0.1) as an ifcx-param source definition, with a report of what did not carry over. */

import { bake, call, volume, withDefaults } from './engine.js';
import { decimal, EPS, Values } from './expr.js';
import { pieces } from './solids.js';

const UNITS = { inches: ['in', 25.4], feet: ['ft', 304.8], millimeters: ['mm', 1], centimeters: ['cm', 10], meters: ['m', 1000] };
const CLASSES = { Casework: 'IfcFurniture', Furniture: 'IfcFurniture', Doors: 'IfcDoor', Windows: 'IfcWindow' };
const TYPES = { length: 'length', angle: 'angle', number: 'dimensionless', integer: 'integer', yes_no: 'boolean', text: 'string' };
/** Planes of the Revit family templates, which a family may use undeclared. FamFab takes them to be at 0. */
const TEMPLATE_PLANES = {
  'center left/right': 'x', 'center (left/right)': 'x', 'center front/back': 'y', 'center (front/back)': 'y', 'ref. level': 'z', 'ref level': 'z',
  'reference plane': 'z', ceiling: 'z', exterior: 'z', interior: 'z', sill: 'z', 'wall closure': 'z',
};
/** Factors on the main sizes that the flex cases are made with: the first two at which every element still holds. */
const FACTORS = [1.25, 1.5, 0.8, 1.1, 0.9];
/** Two faces closer than this are one, in mm: a baked point is rounded to 1 µm. */
const FLUSH = 1e-3;
/** The bakes one family may ask for, and its elements: a small file can name a great many pairs of solid and void. */
const MAX_BAKES = 3000;
const MAX_ELEMENTS = 1000;

const text = (en) => ({ en });
const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

/** Ids from names: camelCase, unique, and never a reserved word. */
function namer() {
  const used = new Set(['true', 'false', 'handedness']);
  return (name, suffix = '') => {
    const words = String(name).normalize('NFKD').replace(/[\u0300-\u036f]/g, '').match(/[A-Za-z0-9]+/g) ?? ['unnamed'];
    const camel = words.map((w, i) => {
      if (i) return w[0].toUpperCase() + w.slice(1);
      return w === w.toUpperCase() ? w.toLowerCase() : w[0].toLowerCase() + w.slice(1);
    }).join('');
    const base = (/^\d/.test(camel) ? `n${camel}` : camel).slice(0, 80);
    let id = base;
    if (used.has(id) && suffix) id = base + suffix;
    for (let n = 2; used.has(id); n++) id = `${base}${suffix}${n}`;
    used.add(id);
    return id;
  };
}

/** What the converter relies on. Whether an expression or an element holds is found later, by name. */
function validate(family) {
  const need = (ok, message) => { if (!ok) throw new Error(`Not a FamFab family: ${message}`); };
  need(isObject(family) && isObject(family.metadata), 'metadata is missing');
  need(family.metadata.schema_version === '0.1', `schema_version is ${JSON.stringify(family.metadata.schema_version)}, not "0.1"`);
  need(Object.hasOwn(UNITS, family.units), `units is ${JSON.stringify(family.units)}`);
  for (const key of ['reference_planes', 'parameters', 'geometry']) {
    need(Array.isArray(family[key]) && family[key].every((v) => isObject(v) && typeof v.name === 'string' && v.name), `${key} is no list of named objects`);
  }
  for (const key of ['constraints', 'subcategories', '_TODO']) need(family[key] === undefined || Array.isArray(family[key]), `${key} is no list`);
  need(family.geometry.length <= MAX_ELEMENTS, `it has more than ${MAX_ELEMENTS} elements`);
  need(family.geometry.every((g) => ['undefined', 'string'].includes(typeof g.subcategory)), 'a subcategory is no text');
  need((family.constraints ?? []).every(isObject), 'constraints is no list of objects');
  for (const key of ['name', 'description']) need(['undefined', 'string'].includes(typeof family.metadata[key]), `metadata.${key} is no text`);
}

/** The default of a parameter as a literal and, for a number, its value. */
function defaultOf({ name, type, default_value: given }, unit) {
  const wrong = () => { throw new Error(`The default of the parameter "${name}" is ${JSON.stringify(given)}, which is no ${type}`); };
  switch (type) {
    case 'yes_no':
      if (![true, false, 0, 1].includes(given)) wrong();
      return { literal: Boolean(given) };
    case 'text':
      if (typeof given !== 'string') wrong();
      return { literal: given.normalize('NFC') };
    case 'integer':
      if (!Number.isSafeInteger(given)) wrong();
      return { literal: given, number: given };
    case 'length': case 'angle': case 'number':
      if (typeof given !== 'number') wrong();
      return { literal: { q: decimal(given), u: { length: unit, angle: 'deg', number: '1' }[type] }, number: given };
    default:
      throw new Error(`The type of the parameter "${name}" is ${JSON.stringify(type)}, which FamFab does not have`);
  }
}

/**
 * Converts at the default sizes and at `factors` of them. `broken` lists the elements that failed, in a way that tells
 * whether another factor fails more of them.
 */
function attempt(family, options, factors) {
  const [unit, mm] = UNITS[family.units];
  const V = new Values(unit, mm, factors.length + 1);
  const report = { failed: [], notCarriedOver: [], notes: [], missingRanges: [], testedSizes: [] };
  const lose = (what, why, value) => report.notCarriedOver.push({ what, why, ...(value !== undefined && { value }) });
  const nameId = namer();
  const materials = { ...options.materials };
  const withMaterials = Object.keys(materials).length > 0;

  // Parameters

  const inputs = {};
  const names = Object.create(null);
  const sizes = factors.map(() => ({}));
  const isMain = (p) => p.type === 'length' && p.instance_or_type === 'instance';
  const scaled = family.parameters.some(isMain) ? isMain : (p) => p.type === 'length';
  for (const p of family.parameters) {
    const token = p.name.replaceAll(' ', '_');
    if (names[token]) throw new Error(`Two parameters are named "${p.name}"`);
    if (p.type === 'material') {
      names[token] = {};
      // Made below, where its name has a URI.
      if (!Object.hasOwn(materials, p.name)) lose(`parameter "${p.name}"`, `a material needs a URI, and the family gives ${JSON.stringify(p.default_value)}`);
      continue;
    }
    const { literal, number } = defaultOf(p, unit);
    const id = nameId(p.name);
    inputs[id] = {
      type: TYPES[p.type], default: literal, label: text(p.name),
      ...(typeof p.description === 'string' && p.description && { description: text(p.description) }),
      ...(['type', 'instance'].includes(p.instance_or_type) && { scope: p.instance_or_type }),
      ...(p.type === 'length' && { displayUnit: unit }), ...(p.type === 'angle' && { displayUnit: 'deg' }),
      ...(typeof p.group === 'string' && { ui: { group: p.group } }),
    };
    if (number === undefined) { names[token] = {}; continue; }
    report.missingRanges.push(id);
    const at = [number, ...factors.map((factor, i) => {
      if (!scaled(p) || number === 0) return number;
      const size = Number((number * factor).toPrecision(12));
      sizes[i][id] = { q: decimal(size), u: unit };
      return size;
    })];
    names[token] = V.value(id, 3, { length: 1, angle: 'angle' }[p.type] ?? 0, at);
  }
  report.testedSizes = [{}, ...sizes];

  // Materials: all solids have one, or none has

  const { length: unnamed } = family.geometry.filter((g) => !g.is_void && !g.subcategory);
  const parts = [...new Set(family.geometry.filter((g) => !g.is_void).map((g) => g.subcategory).filter(Boolean))];
  const materialOf = Object.create(null);
  if (withMaterials) {
    const missing = [...parts, ...(unnamed ? ['*'] : [])].filter((part) => !Object.hasOwn(materials, part) && !Object.hasOwn(materials, '*'));
    if (missing.length) throw new Error(`Give a material for each subcategory or for "*", the rest: ${missing.join(', ')} has none`);
    const known = [...parts, '*', ...family.parameters.filter((p) => p.type === 'material').map((p) => p.name)];
    for (const [name, uri] of Object.entries(materials)) {
      if (!known.includes(name)) throw new Error(`The material for "${name}" names no subcategory of a solid and no material parameter`);
      if (!/^https:\/\/[^\s"<>\\^`{|}\u007f-\uffff]+$/.test(uri)) throw new Error(`The material for "${name}" is no https URI`);
    }
    for (const name of new Set([...parts, ...(unnamed ? ['*'] : []), ...known.filter((n) => n !== '*' && Object.hasOwn(materials, n))])) {
      const id = nameId(name === '*' ? 'material' : name, 'Material');
      const p = family.parameters.find((q) => q.type === 'material' && q.name === name);
      inputs[id] = {
        type: 'material', default: { uri: materials[name] ?? materials['*'] }, label: text(name === '*' ? 'Material' : name),
        ...(p && ['type', 'instance'].includes(p.instance_or_type) && { scope: p.instance_or_type }), ...(p && typeof p.group === 'string' && { ui: { group: p.group } }),
      };
      materialOf[name] = id;
    }
  } else if (parts.length) {
    lose(`subcategories ${parts.join(', ')}`, 'a part needs a material, and none was given: each is the label of its ops only');
  }

  /** Reads the expressions of `owner`, and notes each number that it takes for a length. */
  const reading = (owner) => (source) => {
    const value = V.read(source, names);
    if (V.assumed.delete(source)) report.notes.push(`${owner}: "${source}" gives a number where a length is needed, and is read as ${family.units}.`);
    return value;
  };

  // Planes

  const derived = {};
  const planes = new Map(Object.entries(TEMPLATE_PLANES).map(([name, direction]) => [name, { direction, offset: V.zero }]));
  const declared = [];
  const named = new Set();
  for (const { name, direction, offset, is_reference: reference } of family.reference_planes) {
    if (named.has(name.toLowerCase())) { report.notes.push(`The plane "${name}" is declared twice, and the first one counts, as in FamFab.`); continue; }
    named.add(name.toLowerCase());
    const plane = { name, direction };
    planes.set(name.toLowerCase(), plane);
    try {
      if (!['x', 'y', 'z'].includes(direction)) throw new Error(`its direction is ${JSON.stringify(direction)}`);
      const value = reading(`plane "${name}"`)(offset);
      const id = nameId(name, 'Plane');
      derived[id] = { type: 'length', expr: `= ${value.text}`, label: text(name) };
      plane.offset = V.value(id, 3, 1, value.at);
      declared.push([id, value]);
    } catch (error) {
      plane.error = error.message;
      report.failed.push({ element: `reference plane "${name}"`, reason: error.message });
    }
    if (reference) lose(`is_reference "${reference}" of the plane "${name}"`, 'a derived value has no reference type');
  }

  // Elements

  const values = [{}, ...sizes];
  const document = (ops, more = {}) => ({
    form: 'source', kind: 'definition', language: 'ifcx-param/1.0', id: options.id, version: '1.0.0', class: options.class,
    inputs, derived: { ...derived, ...more }, representations: [{ identifier: 'Body', ops }],
  });
  /** The bounds of `ops` at each size, in mm. An op that fails there is an error. */
  const boundsOf = (ops, more) => values.map((at) => {
    const seen = call('param_preview', { doc: document(ops, more), values: at });
    const [body] = seen.representations ?? [];
    if (!seen.ok || !body?.bounds) throw new Error(seen.diagnostics?.[0]?.message ?? seen.unsupported?.[0]?.message ?? 'it gives no solid');
    return body.bounds;
  });

  /** The meshes of `ops` at size `i`, from the ones made before where there are any. */
  const baked = (ops, more, i) => {
    const doc = withDefaults(document(ops, more), values[i]);
    const key = JSON.stringify(doc);
    if (!options.bakes.has(key)) {
      if (options.bakes.size >= MAX_BAKES) throw new RangeError(`The family needs more than ${MAX_BAKES} bakes to find what its voids cut: split it`);
      try { options.bakes.set(key, { meshes: bake(doc) }); } catch (error) { options.bakes.set(key, { error }); }
    }
    const { meshes, error } = options.bakes.get(key);
    if (error) throw error;
    return meshes;
  };
  /** Whether baked meshes have a face in the plane `at`, in mm, across `axis`. */
  const hasFace = (meshes, axis, at) => meshes.some(({ positions: p, indices }) => {
    for (let t = 0; t < indices.length; t += 3) {
      const [a, b, c] = [0, 1, 2].map((k) => [0, 1, 2].map((j) => p[indices[t + k] * 3 + j] * 1000));
      const [u, v] = [(axis + 1) % 3, (axis + 2) % 3];
      const area = Math.abs((b[u] - a[u]) * (c[v] - a[v]) - (b[v] - a[v]) * (c[u] - a[u])) / 2;
      if (area > FLUSH && [a, b, c].every((q) => Math.abs(q[axis] - at) < FLUSH)) return true;
    }
    return false;
  });

  const opId = namer();
  const elements = [];
  for (const geom of family.geometry) {
    const id = opId(geom.name);
    try {
      if (typeof geom.is_void !== 'boolean') throw new Error(`its is_void is ${JSON.stringify(geom.is_void)}, and not true or false`);
      const plane = typeof geom.sketch_plane === 'string' ? planes.get(geom.sketch_plane.toLowerCase()) : undefined;
      if (!plane) throw new Error(`its sketch plane ${JSON.stringify(geom.sketch_plane)} is not in the family`);
      if (plane.error) throw new Error(`its sketch plane failed: ${plane.error}`);
      const more = {};
      const hoist = (suffix, value) => {
        if (value.c !== undefined || value.zero) return value;
        const name = nameId(`${id}${suffix}`);
        more[name] = { type: value.dim ? 'length' : 'dimensionless', expr: `= ${value.text}` };
        return V.value(name, 3, value.dim, value.at);
      };
      const made = pieces(geom, { V, plane, hoist, read: reading(`"${geom.name}"`) })
        .map((piece, k, all) => ({ ...piece, id: all.length > 1 ? opId(`${id}${k + 1}`) : id }));
      for (const piece of made) {
        piece.bounds = boundsOf(piece.render(piece.id), more);
        if (piece.note) report.notes.push(`"${geom.name}": ${piece.note}.`);
      }
      elements.push({ geom, id, more, pieces: made });
    } catch (error) {
      report.failed.push({ element: geom.name, reason: error instanceof TypeError ? `a member that the schema requires is missing or malformed (${error.message})` : error.message });
    }
  }

  // Constraints hold where the element has a face on the plane at every size

  for (const { geometry, reference_plane: name, type } of family.constraints ?? []) {
    const what = `${type} of "${geometry}" to "${name}"`;
    const element = elements.find(({ geom }) => geom.name === geometry);
    const plane = typeof name === 'string' ? planes.get(name.toLowerCase()) : undefined;
    if (!element || !plane?.offset) { lose(what, 'its element or its plane is not in the definition'); continue; }
    const axis = 'xyz'.indexOf(plane.direction);
    let held = false;
    try {
      held = element.pieces.some((piece) => values.every((_, i) => hasFace(baked(piece.render(piece.id), element.more, i), axis, plane.offset.at[i] * mm)));
    } catch (error) {
      if (error instanceof RangeError) throw error;
      // The element fails below, by name.
    }
    if (!held) lose(what, 'the element has no face on the plane at every tested size, and FamFab does not enforce it either');
  }

  // Voids

  const solids = [];
  const voids = elements.filter(({ geom }) => geom.is_void);
  const cutters = new Map();
  const ops = [];
  const cuts = new Map(voids.map((v) => [v, false]));
  const render = (cutter) => cutter.piece.render(cutter.id, { label: text(cutter.v.geom.name) }, cutter.past);
  /** Whether `cutter` takes volume from `target` at size `i`. Boxes are their own bounds; other solids are baked. */
  const overlaps = (target, cutter, more, i) => {
    const [a, b] = [target.bounds[i], cutter.bounds[i]];
    if (![0, 1, 2].every((k) => Math.min(a.max[k], b.max[k]) - Math.max(a.min[k], b.min[k]) > FLUSH)) return false;
    if (target.box && cutter.box) return true;
    const whole = target.render('target');
    const cut = [...whole, ...cutter.render('cutter'), { id: 'cut', op: 'difference', of: ['target', 'cutter'] }];
    return volume(baked(whole, more, i)) - volume(baked(cut, more, i)) > 1;
  };
  /** The cutters of a piece of `solid`, each run past the faces it ends flush with. */
  const cuttersOf = (target, { geom, more }) => voids.flatMap((v) => v.pieces.flatMap((piece) => {
    let hits;
    try {
      hits = values.map((_, i) => overlaps(target, piece, { ...more, ...v.more }, i));
    } catch (error) {
      if (error instanceof RangeError) throw error;
      throw new Error(`the kernel cannot cut it with "${v.geom.name}": ${error.message}`);
    }
    if (!hits.includes(true)) return [];
    if (hits.includes(false)) report.notes.push(`The void "${v.geom.name}" cuts "${geom.name}" at some of the tested sizes only.`);
    const past = [];
    for (const axis of [0, 1, 2]) {
      for (const [end, side] of ['min', 'max'].entries()) {
        const flush = values.map((_, i) => Math.abs(piece.bounds[i][side][axis] - target.bounds[i][side][axis]) < FLUSH);
        if (flush.every(Boolean) && piece.ends.includes(axis)) past.push([axis, end]);
        else if (flush.includes(true)) report.notes.push(`The void "${v.geom.name}" ends flush with "${geom.name}" along ${'xyz'[axis]} and was not run past it: check the cut there.`);
      }
    }
    const key = JSON.stringify([piece.id, past]);
    if (!cutters.has(key)) cutters.set(key, { v, piece, past, id: [...cutters.values()].some((c) => c.id === piece.id) ? opId(piece.id) : piece.id });
    return [cutters.get(key)];
  }));
  /** One difference after the other, or one for all: the kernel can refuse the one and take the other. */
  const cutOps = (target, used, common, chained) => {
    const whole = `${target.id}_whole`;
    const steps = chained ? used.map((c) => [c]) : [used];
    return [...target.render(whole), ...steps.map((step, k) => ({
      id: k === steps.length - 1 ? target.id : `${target.id}_cut${k + 1}`, op: 'difference', ...(k === steps.length - 1 && common),
      of: [k ? `${target.id}_cut${k}` : whole, ...step.map((c) => c.id)],
    }))];
  };
  const drawn = new Set();
  for (const solid of elements.filter(({ geom }) => !geom.is_void)) {
    const { geom } = solid;
    const named = { label: text(geom.subcategory || geom.name), ...(geom.subcategory && { description: text(geom.name) }) };
    const common = { ...named, ...(withMaterials && { material: `= ${materialOf[geom.subcategory || '*']}`, part: geom.subcategory || 'Body' }) };
    try {
      const all = [];
      const left = values.map(() => 0);
      for (const target of solid.pieces) {
        const used = cuttersOf(target, solid);
        const more = Object.assign({}, solid.more, ...used.map((c) => c.v.more));
        const tries = used.length ? [true, ...(used.length > 1 ? [false] : [])].map((chained) => cutOps(target, used, common, chained)) : [target.render(target.id, common)];
        for (const [k, made] of tries.entries()) {
          try {
            // Only the kernel can say whether a difference holds.
            const rest = values.map((_, i) => made.some((op) => op.op === 'difference') ? volume(baked([...used.flatMap(render), ...made], more, i)) : Infinity);
            rest.forEach((volume, i) => { left[i] += volume; });
            all.push({ made, used });
            break;
          } catch (error) {
            if (error instanceof RangeError) throw error;
            if (k === tries.length - 1) throw new Error(`the kernel cannot cut it${used.length ? ` with ${[...new Set(used.map((c) => `"${c.v.geom.name}"`))].join(', ')}` : ''}: ${error.message}`);
          }
        }
      }
      if (left.some((volume) => volume < 1)) report.notes.push(`The voids leave nothing of "${geom.name}" at ${left.every((volume) => volume < 1) ? 'any' : 'some'} of the tested sizes.`);
      Object.assign(derived, solid.more);
      for (const { made, used } of all) {
        ops.push(...made);
        for (const cutter of used) { drawn.add(cutter); cuts.set(cutter.v, true); }
      }
      solids.push(solid);
    } catch (error) {
      if (error instanceof RangeError) throw error;
      report.failed.push({ element: geom.name, reason: error.message });
    }
  }
  const body = [...[...drawn].flatMap((cutter) => { Object.assign(derived, cutter.v.more); return render(cutter); }), ...ops];
  for (const [{ geom }, cut] of cuts) if (!cut) report.notes.push(`The void "${geom.name}" takes no volume from any solid that converted, so it is left out.`);

  // The whole

  const { metadata } = family;
  let placed = body;
  if (metadata.origin_offset !== undefined) {
    const read = reading('origin_offset');
    const offset = ['x', 'y', 'z'].map((k) => {
      try { return read(metadata.origin_offset?.[k]); } catch (error) { throw new Error(`The ${k} of origin_offset: ${error.message}`); }
    });
    if (offset.some((v) => v.at.some((n) => Math.abs(n) > EPS))) {
      placed = [{ id: opId('origin'), op: 'group', at: { origin: `= [${offset.map((v) => V.neg(v).text).join(', ')}]` }, ops: body }];
      report.notes.push('origin_offset is the point of the family that becomes the origin, so the solids move by its opposite.');
    }
  }
  if (metadata.prompt) lose('metadata.prompt', 'a definition has no member for it', metadata.prompt);
  for (const todo of family._TODO ?? []) lose('_TODO', 'a plan and not a part of the family', todo);
  const definition = {
    ...document(placed),
    label: text(metadata.name || options.name), ...(metadata.description && { description: text(metadata.description) }),
  };
  definition.flex = values.map((at, i) => {
    const { ok, derived: found, diagnostics, problems } = call('param_flex', { doc: definition, values: at });
    if (!ok) throw new Error(`The definition does not evaluate: ${diagnostics?.[0]?.message ?? JSON.stringify(problems)}`);
    return {
      values: at,
      expect: {
        derived: Object.fromEntries(declared.map(([id, value]) => {
          // The digits of the evaluator, once they agree with the family worked out here.
          if (!(Math.abs(found[id] - value.at[i] * mm / 1000) < EPS)) throw new Error(`The plane ${id} is ${found[id]} m and not ${value.at[i]} ${unit}`);
          return [id, { q: decimal(found[id]), u: 'm' }];
        })),
      },
    };
  });
  report.notes = [...new Set(report.notes)];
  return { definition, report, solids: solids.length };
}

/** `name` as the last part of a definition's id. */
export const slugOf = (name) => name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'family';

/**
 * `{ definition, report }` for a FamFab family. `definition` is absent when no solid could be made.
 *
 * `options`: `name` for a family without one, `id`, `class`, and `materials`, URIs by subcategory or material parameter,
 * with `*` for the rest.
 */
export function convert(family, { name = 'family', id, class: given, materials = {} } = {}) {
  validate(family);
  const title = family.metadata.name || name;
  const options = { name, materials, bakes: new Map(), id: id ?? `example.org/famfab/${slugOf(title)}`, class: given ?? CLASSES[family.metadata.category] ?? 'IfcBuildingElementProxy' };

  const alone = attempt(family, options, []);
  const factors = [];
  for (const factor of FACTORS) {
    if (factors.length === 2) break;
    try {
      if (attempt(family, options, [...factors, factor]).report.failed.length === alone.report.failed.length) factors.push(factor);
    } catch (error) {
      if (error instanceof RangeError) throw error;
      // This size does not evaluate: the next one may.
    }
  }
  const { definition, report, solids } = factors.length ? attempt(family, options, factors) : alone;
  if (factors.length < 2) report.notes.push(`Only ${factors.length} of the sizes tried besides the defaults hold, so the definition has fewer than three flex cases.`);
  if (!id) report.notes.push(`The id ${options.id} is a placeholder: give the definition one of your own.`);
  if (!solids) return { report };

  const checked = call('param_check', { doc: definition });
  const cases = call('param_cases', { doc: definition });
  if (!checked.ok || !cases.ok) {
    throw new Error(`The definition does not check: ${checked.diagnostics?.[0]?.message ?? JSON.stringify(cases.cases?.find((c) => !c.pass) ?? cases)}`);
  }
  for (const { path, message } of checked.warnings ?? []) report.notes.push(`${path}: ${message}`);
  return { definition, report };
}
