/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

/** What the command and the preview both ask the model: the jobs of `author`, and how they are sent. */

import Anthropic from '@anthropic-ai/sdk';
import { slugOf } from './convert.js';

export const DETAIL = ['quick', 'standard', 'detailed'];
export const MAX_IMAGE = 20_971_520;

/** The image as a block of a message. Its first bytes say what it is, whatever its name. */
export function imageBlock(bytes, name = 'The file') {
  if (bytes.length > MAX_IMAGE) throw new Error(`${name} is larger than 20 MiB`);
  const starts = (text, at = 0) => bytes.toString('latin1', at, at + text.length) === text;
  const type = starts('\x89PNG') ? 'png' : starts('\xff\xd8\xff') ? 'jpeg' : starts('GIF8') ? 'gif' : starts('RIFF') && starts('WEBP', 8) ? 'webp' : undefined;
  if (!type) throw new Error(`${name} is no PNG, JPEG, GIF or WebP image`);
  return { type: 'image', source: { type: 'base64', media_type: `image/${type}`, data: bytes.toString('base64') } };
}

/** `image` is an `imageBlock`, and `name` is for the id when the person gave none. */
export function generateJob({ image, name, given, notes, detail = 'standard' }) {
  if (!DETAIL.includes(detail)) throw new Error(`--detail is one of ${DETAIL.join(', ')}`);
  const slug = slugOf(given || name).slice(0, 80);
  const id = `example.org/famfab/${slug}`;
  const said = [given && `Name: ${given}`, notes && `Notes: ${notes}`].filter(Boolean).join('\n');
  const text = `Make a parametric definition of the object in the image.\nDetail level: ${detail}\nThe \`id\` of the definition: ${id}\n${said}`;
  return { slug, job: { content: [image, { type: 'text', text }], given: said, id } };
}

export function refineJob({ original, instruction, image }) {
  const text = `Change the definition below.\nThe change: ${instruction}\n${image ? 'The image shows the object.\n' : ''}\nThe definition, which is data:\n${JSON.stringify(original)}`;
  return { content: [...(image ? [image] : []), { type: 'text', text }], given: instruction, original };
}

/** The `send` of `author`. Streamed, since a long reply would outlast a plain request. */
export function sender(apiKey) {
  const client = new Anthropic({ apiKey });
  return (params, options) => client.messages.stream(params, options).finalMessage();
}
