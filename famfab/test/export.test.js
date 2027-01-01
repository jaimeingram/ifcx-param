/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { GeometryProcessor } from '@ifc-lite/geometry';
import { convert } from '../src/convert.js';
import { bake, volume } from '../src/engine.js';
import { exportDefinition, FORMATS } from '../src/export.js';
import { arc, blend, circle, extrusion, family, line, rectangle, sweep } from './helpers.js';

const WHEN = '2027-01-01T00:00:00Z';
const FACTS = { manufacturer: 'Example Ltd', uri: 'https://example.org/product' };
const cabinet = JSON.parse(readFileSync(new URL('fixtures/example-cabinet.json', import.meta.url), 'utf8'));
const cabinetOf = (materials) => ({ ...convert(cabinet, { name: 'example-cabinet', materials }).definition, ...FACTS });
const near = (a, b, share, what) => assert.ok(Math.abs(a - b) <= share * b, `${what}: ${a} and not ${b}`);

// The reader of IFC files, which shares no code with the writer.
const reader = new GeometryProcessor();
after(() => reader.dispose());
async function volumeInIfc(text) {
  await reader.init();
  return volume((await reader.process(new TextEncoder().encode(text))).meshes);
}
const volumeInIfcx = (text) => volume(JSON.parse(text).data.flatMap(({ attributes }) => attributes?.['usd::usdgeom::mesh'] ?? [])
  .map(({ points, faceVertexIndices }) => ({ positions: points.flat(), indices: faceVertexIndices })));

test('each format holds the solids of the definition', async () => {
  const shapes = {
    cabinet,
    cut: family([extrusion(rectangle(0, 0, 10, 8), 0, 4), extrusion(circle(4, 4, 2), 0, 4, { name: 'Hole', is_void: true })]),
    taper: family([blend(rectangle(0, 0, 10, 8), rectangle(1, 2, 6, 4), 0, 5)]),
    cone: family([blend(circle(0, 0, 3), circle(0, 0, 1), 0, 5)]),
    bend: family([sweep(circle(0, 0, 1), [line([0, 0], [10, 0]), arc([10, 0], [14, 4], [10, 4])])]),
  };
  for (const [name, source] of Object.entries(shapes)) {
    const doc = { ...convert(source, { name }).definition, ...FACTS };
    const expected = volume(bake(doc));
    for (const format of Object.values(FORMATS)) {
      const { text } = await exportDefinition(doc, format, { timestamp: WHEN });
      // The reader divides round shapes in its own way.
      near(format === 'IFCX' ? volumeInIfcx(text) : await volumeInIfc(text), expected, 0.01, `${name} in ${format}`);
      if (format !== 'IFCX') assert.match(text, format === 'IFC4' ? /FILE_SCHEMA\(\('IFC4'\)\)/ : /FILE_SCHEMA\(\('IFC4X3_ADD2'\)\)/);
    }
  }
});

test('a file holds the product, its facts and its materials, and is the same every time', async () => {
  const doc = cabinetOf({ '*': 'https://example.org/wood' });
  const { text, issues, unnamed } = await exportDefinition(doc, 'IFC4X3', { timestamp: WHEN });
  assert.deepEqual([issues, unnamed], [[], []]);
  for (const part of [/=IFCFURNITURE\(/, /=IFCFURNITURETYPE\(/, /'Example Ltd'/, /'https:\/\/example\.org\/product'/, /=IFCMATERIAL\(/, /'https:\/\/example\.org\/wood'/]) assert.match(text, part);
  const guids = (step) => [...step.matchAll(/^#\d+=IFC(?:FURNITURE|FURNITURETYPE|PROJECT)\('([^']+)'/gm)].map(([, id]) => id);
  const wider = structuredClone(doc);
  wider.inputs.width.default.q = '40';
  const next = await exportDefinition(wider, 'IFC4X3', { timestamp: WHEN });
  assert.notEqual(next.text, text);
  assert.equal(guids(text).length, 3);
  assert.deepEqual(guids(next.text), guids(text));

  for (const format of Object.values(FORMATS)) assert.equal((await exportDefinition(doc, format, { timestamp: WHEN })).text, (await exportDefinition(doc, format, { timestamp: WHEN })).text, format);
  const ifcx = JSON.parse((await exportDefinition(doc, 'IFCX', { timestamp: WHEN })).text);
  const stored = ifcx.data.find(({ attributes }) => attributes?.['ifcxparam::definition'])?.attributes['ifcxparam::definition'];
  assert.ok(JSON.stringify(stored).includes('example-cabinet'), 'IFCX keeps the definition');
});

test('a material without a URI goes in by its name, and none is made up', async () => {
  const doc = cabinetOf({ '*': 'https://example.org/wood' });
  const [id, input] = Object.entries(doc.inputs).find(([, { type }]) => type === 'material');
  delete input.default;
  input.optional = true;
  // The solids of this input are not there without it, and the placed product always has it.
  const { text, unnamed } = await exportDefinition(doc, 'IFCX', { timestamp: WHEN });
  assert.deepEqual(unnamed, [id]);
  const { attributes } = JSON.parse(text).data.find(({ path }) => path === `material-${id}`);
  assert.deepEqual(Object.keys(attributes['bsi::ifc::material']), ['code']);
});

test('the command', () => {
  const cwd = mkdtempSync(join(tmpdir(), 'famfab-'));
  const cli = fileURLToPath(new URL('../bin/famfab.js', import.meta.url));
  const run = (...args) => {
    const { status, stdout, stderr } = spawnSync(process.execPath, [cli, 'export', ...args], { cwd, encoding: 'utf8' });
    return { status, text: stdout + stderr };
  };
  const facts = ['--manufacturer', FACTS.manufacturer, '--uri', FACTS.uri];
  try {
    const { manufacturer, uri, ...plain } = cabinetOf({});
    const source = JSON.stringify(plain);
    writeFileSync(join(cwd, 'a.definition.json'), source);
    for (const [args, message] of [
      [['a.definition.json', '--format', 'ifc4'], /no manufacturer and no uri.*--manufacturer and --uri/],
      [['a.definition.json', '--format', 'ifc4', '--manufacturer', 'X'], /no uri.*give --uri/],
      [['a.definition.json', '--format', 'ifc4', '--manufacturer', 'X', '--uri', 'not one'], /uri/],
      [['a.definition.json', '--format', 'ifc2x3', ...facts], /--format is one of ifcx, ifc4, ifc4x3/], [['a.definition.json', ...facts], /--format is one of/],
      [['a.definition.json', '--format', 'constructor', ...facts], /--format is one of/],
      [['a.definition.json', '--format', 'ifcx', ...facts, '-o', 'a.definition.json'], /would replace/],
    ]) {
      const wrong = run(...args);
      assert.deepEqual([wrong.status, message.test(wrong.text)], [2, true], wrong.text);
    }
    assert.ok(!existsSync(join(cwd, 'a.ifc4.ifc')), 'a refusal writes nothing');
    symlinkSync(join(cwd, 'a.definition.json'), join(cwd, 'link.json'));
    assert.match(run('a.definition.json', '--format', 'ifcx', ...facts, '-o', 'link.json').text, /would replace/);

    for (const [format, file] of [['ifcx', 'a.ifcx'], ['ifc4', 'a.ifc4.ifc'], ['ifc4x3', 'a.ifc4x3.ifc']]) {
      const made = run('a.definition.json', '--format', format, ...facts);
      assert.deepEqual([made.status, made.text.trim()], [0, file]);
      assert.ok(readFileSync(join(cwd, file), 'utf8').includes(FACTS.uri));
    }
    assert.equal(readFileSync(join(cwd, 'a.definition.json'), 'utf8'), source, 'the definition stays as it is');

    // IFC4 has no such property: a loss. A cut body as a mesh is none.
    const tank = { ...plain, class: 'IfcTank', properties: { 'org.example::prop::Content': { expr: '= 100 l', ifcProperty: { set: 'Pset_TankTypeCommon', name: 'TankNominalCapacity' } } } };
    writeFileSync(join(cwd, 'tank.json'), JSON.stringify(tank));
    const lossy = run('tank.json', '--format', 'ifc4', ...facts);
    assert.deepEqual([lossy.status, /Left out: .*no such property/.test(lossy.text)], [1, true], lossy.text);
    const cut = convert(family([extrusion(rectangle(0, 0, 10, 8), 0, 4), extrusion(circle(4, 4, 2), 0, 4, { name: 'Hole', is_void: true })])).definition;
    writeFileSync(join(cwd, 'cut.json'), JSON.stringify(cut));
    const noted = run('cut.json', '--format', 'ifc4', ...facts);
    assert.deepEqual([noted.status, /Note: .*mesh/.test(noted.text)], [0, true], noted.text);
  } finally {
    rmSync(cwd, { recursive: true });
  }
});
