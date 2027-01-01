/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

/** Definitions written and changed by a model, which works with the two skills and the `param_*` tools. */

import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { call, tools, withDefaults } from './engine.js';

// https://platform.claude.com/docs/en/about-claude/models/overview
export const MODEL = 'claude-opus-5-6';
export const MAX_TURNS = 30;
const MAX_TOKENS = 64_000;
/** The problems of one kind that go back to the model at a time. */
const SHOWN = 10;

const VOLUMES = fileURLToPath(new URL('volumes.js', import.meta.url));
const require = createRequire(import.meta.url);
const SKILLS = [
  new URL('skills/ifcx-param/SKILL.md', pathToFileURL(require.resolve('ifcx-param'))),
  new URL('../skill/SKILL.md', import.meta.url),
].map((url) => readFileSync(url, 'utf8'));

const HOST = `# This host

You run in a command line program. The two skills above are loaded, and the tools are those they name. The program decides the rest:

- Nobody can answer a question. Decide, and say at the hand-over what you decided.
- The program holds the draft. Each tool works on it when you leave out \`doc\`, so leave it out.
- \`param_edit\` changes the draft and returns the check of it without the document.
- Reply without a tool call only when the draft is finished. That reply is the hand-over, for a person who has the file, so do not repeat the document in it. The program then runs \`param_check\` and \`param_cases\` itself, builds the solids with a geometry kernel, and sends back what fails.`;
const WRITE = '- Begin with `param_check` and the whole document as `doc`: that makes it the draft. Do so again only to start over.';
const CHANGE = '- The draft is the definition that the person gave. Only `param_edit` changes it, and no tool takes a `doc`.';

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

/** The draft, and the tools as the model sees them. `original` is the definition to change, and `keep` gets each draft. */
class Desk {
  constructor(original, keep) {
    this.original = original;
    this.draft = original;
    this.keep = keep;
  }

  get tools() {
    return tools.map(({ name, description, inputSchema: { required = [], properties: { doc, ...others }, ...schema } }) => {
      const given = doc && !this.original ? { doc: { ...doc, description: `${doc.description} Without it, the draft.` } } : {};
      const needed = required.filter((member) => member !== 'doc');
      return { name, description, input_schema: { ...schema, properties: { ...given, ...others }, ...(needed.length && { required: needed }) } };
    });
  }

  run(name, input) {
    const tool = tools.find((t) => t.name === name);
    if (!tool) throw new Error(`there is no tool ${name}`);
    const takesDoc = 'doc' in tool.inputSchema.properties;
    const refuse = (path, message) => ({ ok: false, problems: [{ path, message }] });
    if (!takesDoc || !isObject(input)) return call(name, input);
    if (this.original && 'doc' in input) return refuse('/doc', 'the program holds the definition: leave out doc, and change it with param_edit');
    if (this.original && Array.isArray(input.ops) && input.ops.some((op) => op?.path === '')) return refuse('/ops', 'an operation on the whole document would write it anew: name the members to change');
    if (!('doc' in input) && !this.draft) return refuse('/doc', 'there is no draft yet: give the whole document to param_check first');
    const result = call(name, { doc: this.draft, ...input });
    if (name === 'param_check' && 'doc' in input) this.#hold(input.doc);
    if (name !== 'param_edit' || !result.ok) return result;
    const { doc, ...rest } = result;
    this.#hold(doc);
    return rest;
  }

  #hold(doc) {
    let value = doc;
    // The tool has told the model of text that is no JSON.
    if (typeof doc === 'string') try { value = JSON.parse(doc); } catch { return; }
    if (!isObject(value)) return;
    this.keep(value);
    this.draft = value;
  }
}

/** The web addresses in `text`, without the punctuation of a sentence around them. */
const uris = (text) => (text.match(/https?:\/\/[^\s"'<>]+/g) ?? []).map((uri) => uri.replace(/[.,;:!?)\]]+$/, ''));

/** The facts of `doc` that only a person can give, by the path of each: its manufacturer, and every web address. */
function facts(doc, path = '') {
  if (typeof doc === 'string') return path === '/manufacturer' ? [[path, doc]] : uris(doc).map((uri) => [path, uri]);
  return Object.entries(doc ?? {}).flatMap(([key, value]) => facts(value, `${path}/${key}`));
}

/** Whether `given` names `value`: an address as a whole, anything else as whole words. */
const names = (given, value) => (/^https?:/.test(value) ? uris(given).includes(value)
  : new RegExp(`(?<![\\p{L}\\p{N}])${value.replace(/[\\^$.*+?()[\]{}|/-]/g, '\\$&')}(?![\\p{L}\\p{N}])`, 'u').test(given));

/**
 * What keeps `doc` from being saved. `given` is the text that came from the person, `id` the one the definition has to
 * have, and `bare` says that it may do without flex cases. `seconds` limits the kernel, which takes long over many cuts.
 */
export function review(doc, { given = '', id = doc.id, bare = false, seconds = 60 } = {}) {
  const problems = facts(doc).filter(([, value]) => !names(given, value))
    .map(([path, value]) => `${path} holds ${JSON.stringify(value)}, which the person did not give. Remove it, with what needs it.`);
  if (doc.id !== id && !given.includes(doc.id)) problems.push(`The id is ${JSON.stringify(doc.id)} and has to be ${JSON.stringify(id)}.`);
  const checked = call('param_check', { doc });
  if (!checked.ok) return [...problems, `param_check: ${JSON.stringify((checked.diagnostics?.length ? checked.diagnostics : checked.unsupported ?? checked.problems).slice(0, SHOWN))}`];
  const ran = call('param_cases', { doc });
  if (!ran.ok) problems.push(`param_cases: ${JSON.stringify(ran.cases?.filter((c) => !c.pass).slice(0, SHOWN) ?? ran)}`);
  else if (!ran.summary.cases && !bare) problems.push('The definition has no flex cases.');

  const sizes = [...new Map([{}, ...(doc.flex ?? []).filter(({ row }) => row === undefined).map(({ values = {} }) => values)].map((values) => [JSON.stringify(values), values]))]
    .filter(([, values]) => call('param_preview', { doc, values }).ok);
  if (sizes[0]?.[0] !== '{}') problems.push('The definition gives no geometry at its defaults.');
  const input = JSON.stringify(sizes.map(([, values]) => withDefaults(doc, values)));
  const { stdout, stderr, error } = spawnSync(process.execPath, [VOLUMES], { input, encoding: 'utf8', timeout: seconds * 1000, maxBuffer: 2 ** 26 });
  if (error?.code === 'ETIMEDOUT') return [...problems, `The kernel did not build the solids within ${seconds} s. Use fewer or simpler cuts.`];
  if (!stdout) throw new Error(`the kernel stopped: ${error?.message ?? stderr}`);
  const broken = JSON.parse(stdout).flatMap((built, n) => {
    if (built.error) return [`The kernel cannot build the solids at ${sizes[n][0]}: ${built.error}`];
    return built.volume > 0 ? [] : [`There is no solid at ${sizes[n][0]}.`];
  });
  return [...problems, ...broken].slice(0, SHOWN);
}

/** The sizes that `doc` marks as guessed, as `{ id, default, guess }`. */
export const guesses = (doc) => Object.entries({ ...doc.inputs, ...doc.derived }).flatMap(([id, member]) => {
  const { default: value, expr, description } = member ?? {};
  const text = typeof description === 'string' ? description : Object.values(description ?? {})[0];
  const shown = isObject(value) && 'q' in value ? `${value.q} ${value.u}` : value ?? (typeof expr === 'string' ? expr : 'an expression');
  return /^Guessed:/.test(text ?? '') ? [{ id, value: shown, guess: text.replace(/^Guessed:\s*/, '') }] : [];
});

/** The paths at which `b` differs from `a`. A list of another length is one change. */
export function changes(a, b, path = '') {
  const both = [a, b].every(isObject) || ([a, b].every(Array.isArray) && a.length === b.length);
  if (!both) return JSON.stringify(a) === JSON.stringify(b) ? [] : [path];
  return [...new Set([...Object.keys(a), ...Object.keys(b)])].flatMap((key) => changes(a[key], b[key], `${path}/${key.replaceAll('~', '~0').replaceAll('/', '~1')}`));
}

/** The errors of a definition that needs other files or a later release. No edit that a person asks for mends them. */
const BEYOND = /"code":"(unresolved|unsupported)"|\bcatalogMissing\b/;

/**
 * Lets a model write a definition with the id `id`, or change `original`, until `review` finds nothing.
 *
 * `send` takes the parameters of a Messages API request and gives the message. `content` is the first user message, and
 * `given` the part of it that the person wrote. `keep` is called with each new draft. The result has the `draft`, `ok`,
 * the `problems` left, the `message` for the person, and the `turns` and tokens used. A failed request ends the run.
 */
export async function author({ send, content, given, id, original, model = MODEL, maxTurns = MAX_TURNS, keep = () => {}, progress = () => {} }) {
  const desk = new Desk(original, keep);
  const rules = original
    ? { given: [given, ...facts(original).map(([, value]) => value)].join('\n'), id: original.id, bare: !original.flex?.length }
    : { given, id };
  const found = () => {
    // A draft can be anything at all.
    try { return review(desk.draft, rules); } catch (error) { return [`The draft cannot be checked: ${error.message}`]; }
  };
  const messages = [{ role: 'user', content }];
  const system = [...SKILLS, `${HOST}\n${original ? CHANGE : WRITE}`].join('\n\n---\n\n');
  const usage = { input: 0, cached: 0, output: 0 };
  let turns = 0;
  const end = (stopped, message = '') => {
    if (!stopped) return { draft: desk.draft, ok: true, problems: [], message, turns, usage };
    const draft = desk.draft === original ? undefined : desk.draft;
    const left = draft ? found() : [];
    return { draft, ok: false, problems: [stopped, ...left, ...(draft && !left.length ? ['The draft itself passes every check.'] : [])], message, turns, usage };
  };

  const beyond = original ? found().filter((problem) => BEYOND.test(problem)) : [];
  if (beyond.length) return end(`This definition needs more than this program has, so it cannot be refined here: ${beyond.join(' ')}`);

  while (turns < maxTurns) {
    let response;
    try {
      response = await send({ model, max_tokens: MAX_TOKENS, cache_control: { type: 'ephemeral' }, system, tools: desk.tools, messages });
    } catch (error) {
      return end(`The request failed: ${error.message}`);
    }
    turns += 1;
    usage.input += response.usage.input_tokens + (response.usage.cache_creation_input_tokens ?? 0);
    usage.cached += response.usage.cache_read_input_tokens ?? 0;
    usage.output += response.usage.output_tokens;
    const uses = response.content.filter(({ type }) => type === 'tool_use');
    progress(turns, uses.map(({ name }) => name));
    // The blocks go back as they came: the API checks that its own are unchanged.
    if (response.content.length) messages.push({ role: 'assistant', content: response.content });

    if (response.stop_reason === 'tool_use') {
      messages.push({ role: 'user', content: uses.map(({ id, name, input }) => {
        try {
          return { type: 'tool_result', tool_use_id: id, content: JSON.stringify(desk.run(name, input)) };
        } catch (error) {
          return { type: 'tool_result', tool_use_id: id, is_error: true, content: error.message };
        }
      }) });
    } else if (response.stop_reason === 'end_turn') {
      const message = response.content.filter(({ type }) => type === 'text').map(({ text }) => text).join('\n');
      if (original && !changes(original, desk.draft).length) return end('The model changed nothing.', message);
      const problems = desk.draft ? found() : ['There is no draft. Nobody can answer questions: give the whole document to param_check.'];
      if (!problems.length) return end(undefined, message);
      messages.push({ role: 'user', content: `The draft is not finished:\n${problems.map((p) => `- ${p}`).join('\n')}\nCorrect it, then hand over again.` });
    } else {
      // A reply that was cut off can hold half a tool call, so none of it runs.
      return end(`The model stopped early: ${response.stop_reason}`);
    }
  }
  return end(`The model was not done after ${maxTurns} turns`);
}
