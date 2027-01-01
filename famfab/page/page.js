/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// The page of the preview. Texts from a model or a file go in as text and never as HTML.
import * as THREE from './three.module.js';
import { OrbitControls } from './OrbitControls.js';

const $ = (id) => document.getElementById(id);
const textOf = (text) => (typeof text === 'string' ? text : text?.en ?? Object.values(text ?? {})[0]);
const make = (tag, set = {}) => Object.assign(document.createElement(tag), set);
const list = (node, items) => node.replaceChildren(...items.map((item) => make('li', { textContent: item })));

const post = (name, body = {}, more = {}) => fetch(`api/${name}`, { method: 'POST', headers: { 'x-famfab-token': location.hash.slice(1) }, body: JSON.stringify({ ...body, revision: state.revision }), ...more });
async function call(name, body) {
  return sound(await (await post(name, body)).json());
}
/** `answer`, unless it is an error. One that comes with a state says that the page shows an older definition. */
function sound(answer) {
  if (answer.state) take(answer.state);
  if (answer.error) throw new Error(answer.error);
  return answer;
}

let state = {};
let values = {};

// The stage. Lengths are metres and Z is up, as in the definition.
const canvas = document.querySelector('canvas');
const renderer = new THREE.WebGLRenderer({ canvas, antialias: true, alpha: true });
const scene = new THREE.Scene();
const camera = new THREE.PerspectiveCamera(25, 1, 0.001, 1000);
camera.up.set(0, 0, 1);
const sun = new THREE.DirectionalLight(0xffffff, 2.2);
sun.position.set(-1, -2, 3);
scene.add(new THREE.HemisphereLight(0xffffff, 0x8a8378, 1.8), sun);
const product = new THREE.Group();
scene.add(product);
const controls = new OrbitControls(camera, canvas);
const draw = () => renderer.render(scene, camera);
controls.addEventListener('change', draw);
const solid = new THREE.MeshStandardMaterial({ color: 0xd8b98a, roughness: 0.8, polygonOffset: true, polygonOffsetFactor: 1, polygonOffsetUnits: 1 });
const line = new THREE.LineBasicMaterial({ color: 0x4a3a22 });

new ResizeObserver(() => {
  const { clientWidth: width, clientHeight: height } = $('stage');
  renderer.setPixelRatio(devicePixelRatio);
  renderer.setSize(width, height);
  camera.aspect = width / height;
  camera.updateProjectionMatrix();
  draw();
}).observe($('stage'));

function show(meshes, frame) {
  for (const { geometry } of product.children) geometry.dispose();
  product.clear();
  for (const { positions, indices } of meshes) {
    const shape = new THREE.BufferGeometry();
    shape.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
    shape.setIndex(indices);
    const flat = shape.toNonIndexed();
    flat.computeVertexNormals();
    product.add(new THREE.Mesh(flat, solid), new THREE.LineSegments(new THREE.EdgesGeometry(shape, 20), line));
    shape.dispose();
  }
  const box = new THREE.Box3().setFromObject(product);
  const size = box.getSize(new THREE.Vector3());
  $('size').textContent = meshes.length ? `${size.toArray().map((m) => Math.round(m * 1000)).join(' × ')} mm` : '';
  if (frame && meshes.length) {
    const radius = size.length() / 2;
    box.getCenter(controls.target);
    camera.position.copy(controls.target).add(new THREE.Vector3(0.6, -1.3, 0.6).setLength(radius / Math.sin((camera.fov / 2) * Math.PI / 180) / Math.min(1, camera.aspect)));
    controls.update();
  }
  draw();
}

// The sizes.
const isQuantity = (v) => v !== null && typeof v === 'object' && 'q' in v;
const numberOf = (v) => (isQuantity(v) ? Number(v.q) : v);

function wordsOf(value) {
  if (isQuantity(value)) return `${value.q} ${value.u}`;
  const member = value?.enum && state.doc.enums[value.enum].find((m) => (m.id ?? m) === value.member);
  return String(member ? textOf(member.label) ?? value.member : value);
}

/** The controls of one input, or nothing for one that the page cannot set, such as a material. */
function control(id, input) {
  const { type, default: start, step, steps } = input;
  const members = type?.enum && (state.doc.enums?.[type.enum] ?? []).map((member) => ({ enum: type.enum, member: member.id ?? member }));
  const choices = input.allowed ?? members;
  // Each of the steps is a range with a step of its own.
  const range = input.range ?? (steps && [steps[0].range[0], steps.at(-1).range[1]]);
  const row = make('div', { className: 'size' });
  const name = make('label', { textContent: textOf(input.label) ?? id, htmlFor: `size-${id}` });
  name.style.margin = 0;
  row.append(name);
  const set = (value) => { values[id] = value; refresh(); };
  const now = values[id] ?? start;
  const known = { id: `size-${id}` };
  if (choices) {
    const pick = make('select', known);
    const same = now === undefined ? undefined : wordsOf(now);
    if (now === undefined) pick.append(make('option', { textContent: 'not set', value: '', selected: true, disabled: true }));
    choices.forEach((value, n) => pick.append(make('option', { textContent: wordsOf(value), value: n, selected: wordsOf(value) === same })));
    pick.onchange = () => set(choices[pick.value]);
    row.append(pick);
  } else if (type === 'boolean') {
    row.append(make('input', { ...known, type: 'checkbox', checked: Boolean(now), onchange: (event) => set(event.target.checked) }));
  } else if (type === 'string') {
    row.append(make('input', { ...known, type: 'text', value: now ?? '', onchange: (event) => set(event.target.value) }));
  } else if (typeof type === 'string' && !['material', 'path', 'layerSet', 'profileSet'].includes(type)) {
    const unit = start?.u ?? range?.find(isQuantity)?.u ?? input.displayUnit;
    // shortcut: limits in another unit than the default get no slider, and the evaluator still holds them. Convert when such files come up.
    const same = [...(range ?? []), step].every((v) => !isQuantity(v) || v.u === unit);
    const [low, high] = same ? (range ?? []).map((v) => (v === null ? undefined : numberOf(v))) : [];
    const whole = type === 'integer';
    const valueOf = (text) => (whole ? Math.round(Number(text)) : unit ? { q: text, u: unit } : Number(text));
    const grain = (same && step !== undefined && numberOf(step)) || (whole ? 1 : undefined);
    const box = make('input', { ...known, type: 'number', step: 'any', value: numberOf(now) ?? '' });
    row.append(box, make('span', { className: 'soft', textContent: unit ?? '' }));
    const from = numberOf(start);
    if (from !== undefined && same) {
      // An imported file has no limits, so the slider ends at some that the person can pass in the box.
      const [min, max] = [low ?? Math.min(0, from * 2), high ?? (from > 0 ? from * 2 : from + 10)];
      const slide = make('input', { type: 'range', min, max, step: grain ?? 'any', value: numberOf(now), ariaLabel: name.textContent });
      // A slider without a step gives long fractions.
      slide.oninput = () => { box.value = grain ? slide.value : String(Math.min(max, Math.max(min, Number(Number(slide.value).toPrecision(4))))); set(valueOf(box.value)); };
      box.oninput = () => { if (box.value !== '') { slide.value = box.value; set(valueOf(box.value)); } };
      row.append(slide);
      if (!range) row.classList.add('open');
    } else box.oninput = () => { if (box.value !== '') set(valueOf(box.value)); };
  } else return undefined;
  const guess = state.guessed.find((g) => g.id === id);
  if (guess) row.append(make('small', { className: 'warn', textContent: `Guessed: ${guess.guess}` }));
  return row;
}

let asked = 0;
let waiting = false;
let framing = false;
/** Shows the present values. While one answer is on its way only the newest values wait. */
async function refresh(frame = false) {
  asked += 1;
  framing ||= frame;
  if (waiting) return;
  waiting = true;
  let at;
  do {
    at = asked;
    const anew = framing;
    framing = false;
    let answer;
    try { answer = await call('solids', { values }); } catch (error) { answer = { ok: false, message: error.message }; }
    const { ok, message, meshes, warnings = [] } = answer;
    // The last solids stay in view while the values are refused.
    if (ok) show(meshes, anew);
    else if (anew) show([]);
    $('refused').hidden = ok;
    $('refused').textContent = ok ? '' : message;
    $('warnings').textContent = warnings.join(' ');
    for (const button of document.querySelectorAll('#export button[value]')) button.disabled = !ok;
  } while (at !== asked);
  waiting = false;
}

/** Takes the state that the server gave. Sizes that were set stay, unless the definition has another default now. */
function take(next) {
  const before = state.doc;
  state = next;
  const inputs = next.doc?.inputs ?? {};
  const kept = before?.id === next.doc?.id;
  values = Object.fromEntries(Object.entries(values).filter(([id]) => kept && id in inputs && JSON.stringify(inputs[id]) === JSON.stringify(before.inputs?.[id])));
  $('title').textContent = next.title ?? 'famfab';
  document.title = next.title ?? 'famfab';
  $('file').textContent = next.file ?? '';
  $('undo').hidden = !next.canUndo;
  $('fresh').hidden = !next.canAsk || !next.doc;
  $('nokey').hidden = next.canAsk;
  $('start').hidden = Boolean(next.doc) || !next.canAsk;
  $('product').hidden = !next.doc;
  $('refine').hidden = !next.canAsk;
  $('picture').hidden = $('with').hidden = !next.image;
  if (next.image) $('picture').src = next.image;
  if (!next.doc) return;
  // What was typed stays, until the definition has another one.
  for (const member of ['manufacturer', 'uri']) if (!kept || next.doc[member] !== before[member]) $('export').elements[member].value = next.doc[member] ?? '';
  $('sizes').replaceChildren(...Object.entries(inputs).map(([id, input]) => control(id, input)).filter(Boolean));
  $('nolimits').hidden = !document.querySelector('#sizes .open');
  refresh(!kept);
}

// The model.
let stop;
function report(title, text, items = [], bad = false) {
  $('said').hidden = false;
  $('verdict').textContent = title;
  $('verdict').className = bad ? 'bad' : '';
  $('outcome').textContent = text;
  list($('list'), items);
}

async function ask(name, body) {
  const buttons = [...document.querySelectorAll('#generate button, #refine button, #undo, #fresh')];
  for (const button of buttons) button.disabled = true;
  $('work').hidden = false;
  $('said').hidden = true;
  $('turns').textContent = 'The model is at work. This can take some minutes.';
  stop = new AbortController();
  try {
    const response = await post(name, body, { signal: stop.signal });
    let text = '';
    let done;
    for await (const chunk of response.body.pipeThrough(new TextDecoderStream())) {
      const lines = (text + chunk).split('\n');
      text = lines.pop();
      for (const answer of lines.map((l) => JSON.parse(l))) {
        sound(answer);
        if (answer.turn) $('turns').textContent = `Turn ${answer.turn}: ${answer.names.join(', ') || 'the result is being checked'}`;
        if (answer.done) done = answer.done;
      }
    }
    if (!done) throw new Error(text ? sound(JSON.parse(text)).error : 'The preview ended the connection');
    const spent = `${done.turns} turns, ${done.usage.input + done.usage.cached} tokens in (${done.usage.cached} cached), ${done.usage.output} out`;
    if (done.ok) {
      take(done);
      report(name === 'refine' ? 'Changed' : 'Made', `${done.message}\n\n${spent}`, done.changed ?? []);
    } else report('This did not work out', `${done.message}\n\n${done.draft ? `The draft is in ${done.draft}\n` : ''}${spent}`, done.problems, true);
    return done.ok;
  } catch (error) {
    // The result may have come while the stop was on its way, and then it is the present definition.
    const shown = state.revision;
    const now = await call('state').catch(() => undefined);
    if (now && now.revision !== shown) {
      take(now);
      report('Finished before the stop', 'The result is the present definition. Undo goes back.');
    } else report('Stopped', error.name === 'AbortError' ? 'The model was stopped. A draft, when there was one, is in the folder of the preview.' : error.message, [], true);
    return false;
  } finally {
    $('work').hidden = true;
    for (const button of buttons) button.disabled = false;
  }
}

const base64 = (file) => new Promise((done, fail) => {
  const reader = new FileReader();
  reader.onload = () => done(reader.result.slice(reader.result.indexOf(',') + 1));
  reader.onerror = () => fail(reader.error);
  reader.readAsDataURL(file);
});

$('generate').onsubmit = async (event) => {
  event.preventDefault();
  const { image, name, notes, detail } = event.target.elements;
  await ask('generate', { image: await base64(image.files[0]), name: name.value.trim(), notes: notes.value.trim(), detail: detail.value });
};
$('refine').onsubmit = async (event) => {
  event.preventDefault();
  const { instruction, withImage } = event.target.elements;
  if (await ask('refine', { instruction: instruction.value, withImage: withImage.checked })) instruction.value = '';
};
$('stop').onclick = () => stop.abort();
$('fresh').onclick = () => { $('start').hidden = !$('start').hidden; };
$('undo').onclick = async () => {
  try { take(await call('undo')); $('said').hidden = true; } catch (error) { report('Undo', error.message, [], true); }
};
$('reset').onclick = () => { values = {}; take(state); };

function download(text, name) {
  const url = URL.createObjectURL(new Blob([text]));
  make('a', { href: url, download: name }).click();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}
$('export').onsubmit = async (event) => {
  event.preventDefault();
  const { manufacturer, uri } = event.target.elements;
  $('exported').className = '';
  try {
    const { text, file, notes } = await call('export', { format: event.submitter.value, manufacturer: manufacturer.value.trim(), uri: uri.value.trim(), values });
    download(text, file);
    $('exported').textContent = [`${file} is in your downloads.`, ...notes].join(' ');
  } catch (error) {
    $('exported').className = 'bad';
    $('exported').textContent = error.message;
  }
};
$('json').onclick = () => download(`${JSON.stringify(state.doc, null, 2)}\n`, `${state.doc.id.split('/').at(-1)}.definition.json`);

// A preview that was started again has another token, and a browser does not load a page anew for that.
window.onhashchange = () => location.reload();
try { take(await call('state')); } catch (error) { report('The page cannot start', error.message, [], true); }
