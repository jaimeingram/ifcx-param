#!/usr/bin/env node
/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import { spawn } from 'node:child_process';
import { closeSync, existsSync, openSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { basename, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { author, changes, guesses, MAX_TURNS, MODEL } from '../src/author.js';
import { convert } from '../src/convert.js';
import { exportDefinition, FORMATS } from '../src/export.js';
import { generateJob, imageBlock, MAX_IMAGE, refineJob, sender } from '../src/jobs.js';
import { createPreview } from '../src/preview.js';

const USAGE = `famfab import <family.json> [-o <definition.json>] [--id <id>] [--class <IfcClass>] [--material <name>=<uri>]...
famfab generate --image <file> [--name <name>] [--notes <text>] [--detail quick|standard|detailed] [-o <definition.json>]
famfab refine <definition.json> "<instruction>" [--image <file>] [-o <definition.json>]
famfab export <definition.json> --format ifcx|ifc4|ifc4x3 [--manufacturer <name>] [--uri <uri>] [-o <file>]
famfab preview [definition.json] [--image <file>] [--port <n>] [--no-open]

import converts a FamFab family. A material is for a subcategory, for a material parameter, or for the rest with the name "*".
generate, refine and preview send the image and the text to the Anthropic API, with the key in ANTHROPIC_API_KEY. They take
--model <id> (${MODEL}) and --max-turns <n> (${MAX_TURNS}).
export writes the product at its defaults. A file needs a manufacturer and a URI: give those that the definition lacks.
preview opens a page on this computer with the solids, sliders, a box for changes and export. It needs the key only for changes.

The others write an ifcx-param source definition and, beside it, a .report.json.
Exit code: 0 when all went well, 1 when something was left out or only a draft was written, 2 when nothing was.
While the model works, its last draft is in a .draft.json.`;
/** limitEmbedded of spec/limits.md, the limit of a definition too. */
const MAX_BYTES = 4_194_304;

const save = (path, value) => writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);
/** `text` without what could steer a terminal. */
const plain = (text) => text.replace(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/g, ' ');
const beside = (output, kind) => `${output.replace(/(\.definition)?\.json$/i, '')}.${kind}.json`;
const nameOf = (path) => basename(path).replace(/(\.definition)?\.[^.]+$/i, '');

/** Whether both paths name one file, also by a link or in other letter case. */
function isSame(a, b) {
  if (resolve(a) === resolve(b)) return true;
  const [one, two] = [a, b].map((path) => statSync(path, { throwIfNoEntry: false }));
  return Boolean(one && two) && one.ino === two.ino && one.dev === two.dev;
}

function readJson(path) {
  if (statSync(path).size > MAX_BYTES) throw new Error(`${path} is larger than 4 MiB`);
  return JSON.parse(readFileSync(path, 'utf8').replace(/^\uFEFF/, ''));
}

function importFamily(args) {
  const { values, positionals: [source, ...rest] } = parseArgs({
    args, allowPositionals: true,
    options: { output: { type: 'string', short: 'o' }, id: { type: 'string' }, class: { type: 'string' }, material: { type: 'string', multiple: true, default: [] } },
  });
  if (!source || rest.length) throw new Error(USAGE);
  const materials = Object.fromEntries(values.material.map((pair) => {
    const at = pair.indexOf('=');
    if (at < 1) throw new Error(`--material ${pair} is not <name>=<uri>`);
    return [pair.slice(0, at), pair.slice(at + 1)];
  }));
  const name = basename(source).replace(/\.json$/i, '');
  const output = values.output ?? `${name}.definition.json`;
  const reportPath = beside(output, 'report');
  if ([output, reportPath].some((path) => isSame(path, source))) throw new Error('The output would replace the family');

  const { definition, report } = convert(readJson(source), { name, id: values.id, class: values.class, materials });
  for (const { element, reason } of report.failed) console.error(plain(`Failed: ${element}: ${reason}`));
  save(reportPath, report);
  if (!definition) throw new Error(`No solid could be made. The reasons are in ${reportPath}`);
  save(output, definition);
  console.log(`${output}\n${reportPath}: ${report.failed.length} failed, ${report.notCarriedOver.length} not carried over, ${report.missingRanges.length} inputs without a range`);
  return report.failed.length ? 1 : 0;
}

function readImage(path) {
  if (statSync(path).size > MAX_IMAGE) throw new Error(`${path} is larger than 20 MiB`);
  return imageBlock(readFileSync(path), path);
}

const MODEL_OPTIONS = { output: { type: 'string', short: 'o' }, image: { type: 'string' }, model: { type: 'string', default: MODEL }, 'max-turns': { type: 'string', default: String(MAX_TURNS) } };

function turnsOf(values) {
  const turns = Number(values['max-turns']);
  if (!Number.isInteger(turns) || turns < 1) throw new Error('--max-turns is a whole number from 1');
  return turns;
}

/** Throws when `path` cannot be written, and leaves it as it is. */
function checkWritable(path) {
  const there = existsSync(path);
  closeSync(openSync(path, 'a'));
  if (!there) rmSync(path);
}

/** Runs the model on `job`, `{ content, given, id, original }`, and writes what comes of it. */
async function write(job, values, output, sources) {
  const maxTurns = turnsOf(values);
  const [draftPath, reportPath] = [beside(output, 'draft'), beside(output, 'report')];
  // All of this before the model costs anything.
  if ([output, draftPath, reportPath].some((path) => sources.some((source) => isSame(path, source)))) throw new Error('The output would replace a file that it is made from');
  const taken = [output, draftPath, reportPath].find((path) => existsSync(path));
  if (taken && !values.output) throw new Error(`${taken} exists: name the output with -o, which may replace files`);
  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey) throw new Error('ANTHROPIC_API_KEY is not set');

  for (const path of [output, draftPath, reportPath]) checkWritable(path);

  const { draft, ok, problems, message, turns, usage } = await author({
    ...job, model: values.model, maxTurns,
    send: sender(apiKey),
    // Each draft is paid for, so it is on disk before the next request.
    keep: (draft) => save(draftPath, draft),
    progress: (turn, names) => console.error(plain(`Turn ${turn}: ${names.join(', ') || 'hand-over, now checked'}`)),
  });
  const guessed = draft ? guesses(draft) : [];
  const changed = job.original && draft ? changes(job.original, draft) : undefined;
  save(reportPath, { ok, problems, model: values.model, turns, tokens: usage, guessed, changed, message });
  if (!ok) {
    if (message) console.error(plain(message));
    for (const problem of problems) console.error(plain(problem));
    console.error(plain(draft ? `The draft is in ${draftPath}, and what is wrong in ${reportPath}` : `There is no draft. What went wrong is in ${reportPath}`));
    return draft ? 1 : 2;
  }
  save(output, draft);
  rmSync(draftPath, { force: true });
  console.log(plain(message));
  if (changed) console.log(plain(`\nChanged:\n${changed.map((path) => `- ${path}`).join('\n')}`));
  console.log(`\nGuessed sizes: ${guessed.length || 'none marked'}`);
  for (const { id, value, guess } of guessed) console.log(plain(`- ${id} (${value}): ${guess}`));
  console.log(plain(`\n${output}\n${reportPath}: ${turns} turns, ${usage.input + usage.cached} tokens in (${usage.cached} cached), ${usage.output} out`));
  return 0;
}

function generate(args) {
  const { values, positionals } = parseArgs({ args, options: { ...MODEL_OPTIONS, name: { type: 'string' }, notes: { type: 'string' }, detail: { type: 'string', default: 'standard' } } });
  if (!values.image || positionals.length) throw new Error(USAGE);
  const { slug, job } = generateJob({ image: readImage(values.image), name: nameOf(values.image), given: values.name, notes: values.notes, detail: values.detail });
  return write(job, values, values.output ?? `${slug}.definition.json`, [values.image]);
}

function refine(args) {
  const { values, positionals: [source, instruction, ...rest] } = parseArgs({ args, allowPositionals: true, options: MODEL_OPTIONS });
  if (!source || !instruction?.trim() || rest.length) throw new Error(USAGE);
  const original = readJson(source);
  if (original?.kind !== 'definition') throw new Error(`${source} is no ifcx-param definition`);
  const job = refineJob({ original, instruction, image: values.image && readImage(values.image) });
  const inPlace = values.output !== undefined && isSame(values.output, source);
  return write(job, values, values.output ?? `${nameOf(source)}.refined.definition.json`, [...(inPlace ? [] : [source]), ...(values.image ? [values.image] : [])]);
}

async function exportFile(args) {
  const { values, positionals: [source, ...rest] } = parseArgs({
    args, allowPositionals: true,
    options: { output: { type: 'string', short: 'o' }, format: { type: 'string' }, manufacturer: { type: 'string' }, uri: { type: 'string' } },
  });
  if (!source || rest.length) throw new Error(USAGE);
  if (!Object.hasOwn(FORMATS, values.format ?? '')) throw new Error(`--format is one of ${Object.keys(FORMATS).join(', ')}`);
  const output = values.output ?? `${nameOf(source)}.${{ ifcx: 'ifcx', ifc4: 'ifc4.ifc', ifc4x3: 'ifc4x3.ifc' }[values.format]}`;
  if (isSame(output, source)) throw new Error('The output would replace the definition');
  const { manufacturer, uri } = values;
  const doc = { ...readJson(source), ...(manufacturer && { manufacturer }), ...(uri && { uri }) };
  const { text, issues, unnamed } = await exportDefinition(doc, FORMATS[values.format]);
  writeFileSync(output, text);
  const lost = issues.filter(({ effect }) => effect === 'loss' || effect === 'dropped');
  for (const issue of issues) console.error(plain(`${lost.includes(issue) ? 'Left out' : 'Note'}: ${issue.message}`));
  if (unnamed.length) console.error(plain(`Materials without a URI, in the file by name only: ${unnamed.join(', ')}`));
  console.log(plain(output));
  return lost.length ? 1 : 0;
}

/** Opens `url` in the browser of the person. They have the address on the screen when that fails. */
function openBrowser(url) {
  const [command, ...args] = { darwin: ['open'], win32: ['rundll32', 'url.dll,FileProtocolHandler'] }[process.platform] ?? ['xdg-open'];
  // The browser has no use for the key.
  const { ANTHROPIC_API_KEY, ...env } = process.env;
  spawn(command, [...args, url], { stdio: 'ignore', detached: true, env }).on('error', () => {}).unref();
}

async function preview(args) {
  const { output, ...options } = MODEL_OPTIONS;
  const { values, positionals: [source, ...rest] } = parseArgs({ args, allowPositionals: true, options: { ...options, port: { type: 'string', default: '0' }, 'no-open': { type: 'boolean' } } });
  if (rest.length) throw new Error(USAGE);
  const doc = source && readJson(source);
  if (source && doc?.kind !== 'definition') throw new Error(`${source} is no ifcx-param definition`);
  if (values.image && !source) throw new Error('--image is the picture of a definition: to start from an image, give none and choose it on the page');
  const apiKey = process.env.ANTHROPIC_API_KEY;
  const { server, token } = createPreview({
    doc, name: source && nameOf(source), image: values.image && readImage(values.image), folder: process.cwd(),
    send: apiKey ? sender(apiKey) : undefined, model: values.model, maxTurns: turnsOf(values),
  });
  await new Promise((done, fail) => { server.once('error', fail).listen(Number(values.port), '127.0.0.1', done); });
  const url = `http://127.0.0.1:${server.address().port}/#${token}`;
  console.log(`${url}\nStop with Ctrl+C.${apiKey ? '' : '\nANTHROPIC_API_KEY is not set, so the page shows and exports, and asks no model.'}`);
  if (!values['no-open']) openBrowser(url);
  return 0;
}

const COMMANDS = { import: importFamily, generate, refine, export: exportFile, preview };
const [command, ...args] = process.argv.slice(2);
try {
  if (!Object.hasOwn(COMMANDS, command ?? '')) throw new Error(USAGE);
  process.exitCode = await COMMANDS[command](args);
} catch (error) {
  console.error(plain(error.message));
  process.exitCode = 2;
}
