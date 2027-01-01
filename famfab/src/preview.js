/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

/** The local preview: a server for one person on one computer, and the page in `page/`. */

import { randomBytes, timingSafeEqual } from 'node:crypto';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { Worker } from 'node:worker_threads';
import { author, changes, guesses } from './author.js';
import { FORMATS } from './export.js';
import { generateJob, imageBlock, refineJob } from './jobs.js';

const require = createRequire(import.meta.url);
const three = (path) => readFileSync(join(dirname(require.resolve('three')), path));
const page = (name) => readFileSync(new URL(`../page/${name}`, import.meta.url));
const SCRIPT = 'text/javascript; charset=utf-8';
const FILES = {
  '/': () => ['text/html; charset=utf-8', page('index.html')],
  '/page.js': () => [SCRIPT, page('page.js')],
  '/three.module.js': () => [SCRIPT, three('three.module.js')],
  '/three.core.js': () => [SCRIPT, three('three.core.js')],
  // A page without inline scripts has no import map, so the one import by name becomes a path.
  '/OrbitControls.js': () => [SCRIPT, three('../examples/jsm/controls/OrbitControls.js').toString().replace("from 'three'", "from './three.module.js'")],
};
/** An image of 20 MiB in base64, and the text beside it. */
const MAX_BODY = 30_000_000;
const HEADERS = {
  'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer',
  'content-security-policy': "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src data:; connect-src 'self'; form-action 'none'; frame-ancestors 'none'",
};

const textOf = (text) => (typeof text === 'string' ? text : text?.en ?? Object.values(text ?? {})[0]);
const save = (path, value) => writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);

/** The calls of `worker.js`, each ended after `seconds`. */
function kernel(seconds) {
  let worker;
  let last = 0;
  const waiting = new Map();
  const end = (reason) => {
    worker?.terminate();
    worker = undefined;
    for (const { fail } of waiting.values()) fail(new Error(reason));
    waiting.clear();
  };
  const start = () => {
    // The thread has no use for the key.
    const started = new Worker(new URL('worker.js', import.meta.url), { env: {} });
    started.on('message', ({ id, value, error }) => {
      const call = waiting.get(id);
      waiting.delete(id);
      if (error) call?.fail(new Error(error)); else call?.done(value);
    });
    started.on('error', (error) => { if (worker === started) end(error.message); });
    started.unref();
    return started;
  };
  const run = async (name, ...args) => {
    worker ??= start();
    const id = last += 1;
    let timer;
    try {
      return await new Promise((done, fail) => {
        waiting.set(id, { done, fail });
        timer = setTimeout(() => end(`The kernel was stopped after ${seconds} s. The definition has too many cuts for it at these sizes.`), seconds * 1000);
        worker.postMessage({ id, name, args });
      });
    } finally {
      clearTimeout(timer);
    }
  };
  return { run, end };
}

async function bodyOf(request) {
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > MAX_BODY) throw new Error('The request is too large');
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

/**
 * The server of a preview, not yet listening, with the `token` that each call needs. `doc`, the `name` of its file and
 * `image`, an `imageBlock`, are there when the person gave them. `send` is that of `jobs.js`, and without it the model is
 * out of reach. The kernel gets `seconds` for one answer. Each accepted definition is a file of its own in `folder`: none is ever replaced.
 */
export function createPreview({ doc, name = 'preview', image, folder, send, model, maxTurns, seconds = 20 }) {
  const token = randomBytes(24).toString('base64url');
  /** The definitions so far, the one in use last. */
  const past = doc ? [{ doc, image, name }] : [];
  let busy = false;
  /** Counts the changes of `past`. A page that shows another definition, such as a second tab, is told so. */
  let revision = 0;
  const { run: inKernel, end } = kernel(seconds);

  const state = (more) => {
    const now = past.at(-1);
    return {
      revision, canAsk: Boolean(send), canUndo: past.length > 1, doc: now?.doc, title: now && (textOf(now.doc.name) ?? now.doc.id?.split?.('/').at(-1)), file: now?.file,
      image: now?.image && `data:${now.image.source.media_type};base64,${now.image.source.data}`, guessed: now ? guesses(now.doc) : [], ...more,
    };
  };

  /** Names that no file has, held by the report, so that a second preview in the folder takes others. */
  function reserve(base) {
    for (let n = 1; ; n += 1) {
      const [file, draft, report] = ['definition', 'draft', 'report'].map((kind) => join(folder, `${base}.preview-${n}.${kind}.json`));
      if ([file, draft].some(existsSync)) continue;
      try {
        writeFileSync(report, '{ "ok": false, "problems": ["The run did not end"] }\n', { flag: 'wx' });
        return { file, draft, report };
      } catch (error) {
        if (error.code !== 'EEXIST') throw new Error(`The folder takes no files, so nothing was asked: ${error.message}`);
      }
    }
  }

  /** Runs a job and sends a line of JSON for each turn, then one with the outcome. It stops when the page goes away. */
  async function run(response, { job, base, picture }) {
    // Before the first request: what is paid for has to have a place.
    const paths = reserve(base);
    const stop = new AbortController();
    response.on('close', () => stop.abort());
    const say = (value) => response.write(`${JSON.stringify(value)}\n`);
    response.writeHead(200, { ...HEADERS, 'content-type': 'application/x-ndjson' });
    const { draft, ok, problems, message, turns, usage } = await author({
      ...job, model, maxTurns,
      send: (params) => send(params, { signal: stop.signal }),
      keep: (next) => save(paths.draft, next),
      progress: (turn, names) => say({ turn, names }),
    });
    const changed = job.original && draft ? changes(job.original, draft) : undefined;
    save(paths.report, { ok, problems, model, turns, tokens: usage, guessed: draft ? guesses(draft) : [], changed, message });
    if (ok) {
      save(paths.file, draft);
      rmSync(paths.draft, { force: true });
      past.push({ doc: draft, image: picture, name: base, file: paths.file });
      revision += 1;
    }
    say({ done: state({ ok, problems, message, changed, turns, usage, ...(!ok && draft && { draft: paths.draft }) }) });
  }

  const CALLS = {
    state: () => state(),
    solids: ({ values }) => inKernel('solids', past.at(-1).doc, values),
    export: async ({ format, manufacturer, uri, values }) => {
      if (!Object.hasOwn(FORMATS, format)) throw new Error('There is no such format');
      const now = past.at(-1);
      const { text, issues, unnamed } = await inKernel('export', { ...now.doc, ...(manufacturer && { manufacturer }), ...(uri && { uri }) }, FORMATS[format], { values });
      return { text, file: `${now.name}.${format === 'ifcx' ? format : `${format}.ifc`}`, notes: [...issues.map(({ message }) => message), ...unnamed.map((input) => `The material ${input} has no URI and is there by name only`)] };
    },
    undo: () => {
      if (busy) throw new Error('The model is still at work');
      if (past.length > 1) { past.pop(); revision += 1; }
      return state();
    },
  };
  const JOBS = {
    generate: ({ image: data, name: given, notes, detail }) => {
      const picture = imageBlock(Buffer.from(String(data), 'base64'));
      const { job, slug } = generateJob({ image: picture, name: 'product', given, notes, detail });
      return { job, base: slug, picture };
    },
    refine: ({ instruction, withImage }) => {
      const now = past.at(-1);
      if (!instruction?.trim()) throw new Error('Say what to change');
      return { job: refineJob({ original: now.doc, instruction, image: withImage ? now.image : undefined }), base: now.name, picture: now.image };
    },
  };

  const allowed = (given) => typeof given === 'string' && given.length === token.length && timingSafeEqual(Buffer.from(given), Buffer.from(token));
  const server = createServer(async (request, response) => {
    const answer = (status, type, body) => { response.writeHead(status, { ...HEADERS, 'content-type': type }); response.end(body); };
    const refuse = (status, error) => answer(status, 'application/json', JSON.stringify({ error }));
    try {
      // Another name for this address is a page elsewhere that had it resolve to here.
      if (request.headers.host !== `127.0.0.1:${server.address().port}`) return refuse(403, 'Wrong host');
      if (request.method === 'GET' && Object.hasOwn(FILES, request.url)) return answer(200, ...FILES[request.url]());
      const name = request.url.replace(/^\/api\//, '');
      const [known, job] = [Object.hasOwn(CALLS, name), Object.hasOwn(JOBS, name)];
      if (request.method !== 'POST' || (!known && !job)) return refuse(404, 'Not found');
      // Only the page that the command opened has the token, so no other site can spend the person's money.
      if (!allowed(request.headers['x-famfab-token'])) return refuse(403, 'Open the address that the command printed');
      const body = await bodyOf(request);
      if (!past.length && name !== 'state' && name !== 'generate') throw new Error('There is no definition yet');
      if (name !== 'state' && name !== 'generate' && body.revision !== revision) return answer(409, 'application/json', JSON.stringify({ error: 'The definition has changed since. This is the present one.', state: state() }));
      if (known) return answer(200, 'application/json', JSON.stringify(await CALLS[name](body)));
      if (!send) throw new Error('ANTHROPIC_API_KEY is not set');
      if (busy) return refuse(409, 'The model is still at work');
      const next = JOBS[name](body);
      busy = true;
      try { await run(response, next); } finally { busy = false; }
      response.end();
    } catch (error) {
      if (response.headersSent) response.end(`${JSON.stringify({ error: error.message })}\n`);
      else refuse(400, error.message);
    }
  });
  server.on('close', () => end('The preview has ended'));
  return { server, token };
}
