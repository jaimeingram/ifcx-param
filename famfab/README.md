# famfab

Makes ifcx-param source definitions from [FamFab](https://github.com/kilkellym/ArchSmarterFamFab) families (JSON, schema 0.1)
and from images. It is an adapter and not part of the standard. The package is private.

## Convert a family

```sh
node bin/famfab.js import cabinet.json
```

This writes `cabinet.definition.json` and `cabinet.report.json`. The exit code is 0 when every element converted, 1 when
one did not, and 2 when no definition was written.

| Option | For |
|---|---|
| `-o <file>` | the definition; the report goes beside it |
| `--id <id>` | the id of the definition, a placeholder without it |
| `--class <IfcClass>` | a better class than the one of the category |
| `--material <name>=<uri>` | the material of a subcategory or of a material parameter, or with the name `*` of the rest |

### The report

- `failed`: elements left out, with the reason. Nothing is approximated.
- `notCarriedOver`: what a definition has no place for, such as the prompt and reference types.
- `notes`: choices to look at, such as a void that cuts nothing or a plain number read as a length.
- `missingRanges`: inputs without a range. FamFab has none, and none is made up.
- `testedSizes`: the sizes of the flex cases, the defaults first.

### What it does

- Expressions stay live and get units: `Width - 3` becomes `= width - 3 in`. One that cannot be evaluated is an error, where
  FamFab takes it as 0.
- A void is a `difference` on each solid it takes volume from at a tested size. A cutter that ends flush with the outside
  of its target runs 1 mm past it.
- Without materials from the caller, the subcategory is the label of an op and there are no parts.
- `origin_offset` is the point that becomes the origin.
- A blend between equal circles with offset centers has ends square to its axis, as in the FamFab generator. The FamFab
  viewer draws them parallel to the sketch plane.
- These fail: a sweep of anything but a rectangle or a circle, a corner in a sweep other than that of a rectangle between two
  lines, and a blend between unlike shapes, polygons, or circles that differ in both radius and center.

## Make a definition from an image, and change one

```sh
export ANTHROPIC_API_KEY=...
node bin/famfab.js generate --image bookcase.jpg --name "Hall bookcase" --notes "1200 mm wide" --detail standard
node bin/famfab.js refine hall-bookcase.definition.json "five shelves instead of four"
```

`generate` writes `hall-bookcase.definition.json`, and `refine` writes `hall-bookcase.refined.definition.json`. With `-o` either
may replace a file, also the one it started from. Without it, neither does.

| Option | For |
|---|---|
| `--image <file>` | PNG, JPEG, GIF or WebP; `refine` works without one too |
| `--name`, `--notes` | what the image does not say: sizes, materials, parts out of view |
| `--detail` | `quick`, `standard` (the default) or `detailed` |
| `--model <id>` | a [model](https://platform.claude.com/docs/en/about-claude/models/overview), `claude-opus-5-6` without it |
| `--max-turns <n>` | the most requests of one run, 30 without it |

- The image, the text and the definition go to the Anthropic API, and each run costs tokens. The report says how many. The
  key comes from the environment and is written nowhere.
- The model works with the two skills and the `param_*` tools. A definition is saved only when `param_check` and `param_cases`
  are clean, the geometry kernel builds its solids at the sizes of its flex cases, and its `manufacturer` and every web
  address in it are in the text or the definition that you gave.
- The last draft is in a `.draft.json` while the model works, and stays there when the run fails or is interrupted. The
  report then says what is wrong, and the exit code is 1, or 2 when there is no draft. `refine` can go on from a draft.
- `refine` takes no definition that needs other files, such as a catalogue package, or a later release than 1.0.
- The report lists each guessed size, and for `refine` each path that changed. Read both: no check can tell that a part is
  missing or in the wrong place.

## Preview

```sh
export ANTHROPIC_API_KEY=...
node bin/famfab.js preview
node bin/famfab.js preview cabinet.definition.json --image cabinet.jpg
```

This opens a page in the browser. Without a file it starts from an image that you choose there. It shows the solids, a slider for
each size, the source image, a box for changes, and export at the sizes that are set. Ctrl+C ends it.

- Sliders and export need no key. Generating and changing ask the model, as `generate` and `refine` do, and take the same
  `--model` and `--max-turns`. Stop, or closing the page, ends the requests.
- Each definition that is made or changed is a new file in the current folder, `hall.preview-1.definition.json` and so on, with
  its report. No file is replaced, and undo goes back to the one before.
- A change starts from the defaults of the definition and not from the sliders. Sizes that were set stay set after it.
- A definition that needs other files, such as a catalogue package, cannot be exported or changed, here or with the commands.
- The server listens on this computer only, and answers only the page with the token in the printed address. The page never
  gets the key.
- `--port <n>` takes a fixed port, and `--no-open` only prints the address.

## Write a file

```sh
node bin/famfab.js export hall-bookcase.definition.json --format ifc4x3 --manufacturer "Example Ltd" --uri https://example.org/hall-bookcase
```

This writes `hall-bookcase.ifc4x3.ifc`: a project with one storey, and in it the product at its defaults. The other formats
are `ifc4` and `ifcx`, and `-o` names another file. A file there is replaced.

- A type in a file needs a manufacturer and a URI. Without them in the definition or the options there is no file, since the
  command does not make them up. The options win over the definition, and the definition on disk stays as it is.
- IFCX holds the definition with its values and meshes, so it stays parametric. IFC4 and IFC4X3 hold the solids at the
  defaults. Extrusions and revolutions stay solids there, and a cut body is a mesh.
- The ids in the file follow from the id of the definition, so the next export describes the same product.
- The exit code is 1 when the format has no place for something, which the command then names.

## The skill

[`skill/SKILL.md`](skill/SKILL.md) teaches an agent to turn an image into a definition, without FamFab's format in between.
It adds to the [ifcx-param skill](../npm/skills/ifcx-param/SKILL.md), so an agent needs both, and the `param_*` tools of the
[MCP server](../npm/README.md). Link or copy each folder to where your agent reads skills.

## Test

`../npm` has to be built first ([how](../npm/README.md#build-and-test)), which needs Rust.

```sh
npm ci
npm test
```

Without Rust, `npm install --no-save ifcx-param@0.6.0` after `npm ci` takes the published package instead.

FamFab's MIT notice is in [THIRD-PARTY.md](THIRD-PARTY.md).
