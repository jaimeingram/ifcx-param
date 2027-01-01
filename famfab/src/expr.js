/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

/**
 * FamFab expressions, which have no units, as ifcx-param expression text, which is checked for them.
 *
 * A value holds its `text` and what it comes to at each tested size (`at`, lengths in the units of the family), so a
 * caller can order bounds or find a right angle while the text stays parametric. `dim` is the exponent of length, or
 * 'angle', and `c` the number of a constant without a unit.
 */

export const EPS = 1e-9;
const MAX_TEXT = 1000;
const MAX_DEPTH = 50;

/** A number as the text of a literal, which has no exponent and no leading zeros. */
export function decimal(n) {
  if (!Number.isFinite(n) || Math.abs(n) >= 1e15) throw new Error(`${n} is out of range`);
  const text = String(n);
  return text.includes('e') ? n.toFixed(20).replace(/\.?0+$/, '') || '0' : text;
}

/** The tree of an expression: a number or the text of one. */
export function parse(source) {
  if (typeof source === 'number') return source < 0 || Object.is(source, -0) ? { op: 'neg', a: { num: decimal(-source) } } : { num: decimal(source) };
  if (typeof source !== 'string' || !source.trim()) throw new Error('an expression is missing');
  if (source.length > MAX_TEXT) throw new Error(`an expression is longer than ${MAX_TEXT} characters`);
  const tokens = source.match(/\d+\.?\d*|\.\d+|[A-Za-z_]\w*|\S/g);
  let at = 0;
  let depth = 0;
  const fail = () => { throw new Error(`"${source}" cannot be read at ${tokens[at] === undefined ? 'its end' : `"${tokens[at]}"`}`); };
  const binary = (ops, next) => () => {
    let a = next();
    while (ops.includes(tokens[at])) a = { op: tokens[at++], a, b: next() };
    return a;
  };
  const atom = () => {
    if (++depth > MAX_DEPTH) throw new Error(`"${source}" is nested too deeply`);
    const token = tokens[at];
    let node;
    if (token === '-' || token === '+') {
      at++;
      const a = atom();
      node = token === '-' ? { op: 'neg', a } : a;
    } else if (token === '(') {
      at++;
      node = sum();
      if (tokens[at++] !== ')') { at--; fail(); }
    } else if (/^[\d.]/.test(token ?? '') && token !== '.') {
      at++;
      node = { num: token.replace(/^0+(?=\d)/, '').replace(/^\./, '0.').replace(/\.$/, '') };
    } else if (/^[A-Za-z_]/.test(token ?? '')) {
      at++;
      node = { ref: token };
    } else fail();
    depth--;
    return node;
  };
  const sum = binary(['+', '-'], binary(['*', '/'], atom));
  const tree = sum();
  if (at < tokens.length) fail();
  return tree;
}

const DIM = (d) => (d === 'angle' ? 'an angle' : d === 0 ? 'a number' : d === 1 ? 'a length' : `a length to the power ${d}`);

/** Values over `sizes` tested sizes, with lengths in `unit`, which has `mm` millimetres. */
export class Values {
  constructor(unit, mm, sizes) {
    // What `read` took for a length although it is a number: the source, for a report.
    Object.assign(this, { unit, mm, sizes, assumed: new Set() });
    this.zero = this.length(0);
  }

  value(text, rank, dim, at, more) { return { text, rank, dim, at, ...more }; }
  constant(n) { return this.value(decimal(n), n < 0 ? 2 : 3, 0, Array(this.sizes).fill(n), { c: n }); }
  length(n, text = decimal(n)) { return this.value(`${text} ${this.unit}`, 3, 1, Array(this.sizes).fill(n), { zero: n === 0 }); }
  /** One millimetre, whatever the unit. */
  get millimetre() { return this.value('1 mm', 3, 1, Array(this.sizes).fill(1 / this.mm)); }

  neg(a) {
    if (a.zero || a.c === 0) return a;
    if (a.c !== undefined) return this.constant(-a.c);
    if (a.negates) return a.negates;
    return this.value(`-${a.rank < 3 ? `(${a.text})` : a.text}`, 2, a.dim, a.at.map((v) => -v), { negates: a });
  }

  add(a, b) {
    if (a.zero || a.c === 0) return b;
    if (b.zero || b.c === 0) return a;
    if (b.negates) return this.sub(a, b.negates);
    if (a.c !== undefined && b.c !== undefined) return this.constant(a.c + b.c);
    return this.value(`${a.text} + ${this.right(b, 2)}`, 1, a.dim, a.at.map((v, i) => v + b.at[i]));
  }

  sub(a, b) {
    if (b.zero || b.c === 0) return a;
    if (a.zero || a.c === 0) return this.neg(b);
    if (b.negates) return this.add(a, b.negates);
    if (a.c !== undefined && b.c !== undefined) return this.constant(a.c - b.c);
    return this.value(`${a.text} - ${this.right(b, 2)}`, 1, a.dim, a.at.map((v, i) => v - b.at[i]));
  }

  mul(a, b) {
    const dim = a.dim + b.dim;
    if (a.zero || b.zero || a.c === 0 || b.c === 0) return dim === 1 ? this.zero : dim === 0 ? this.constant(0) : this.times(a, b, dim);
    for (const [x, y] of [[a, b], [b, a]]) {
      if (x.c === 1) return y;
      if (x.c === -1) return this.neg(y);
    }
    return this.times(a, b, dim);
  }

  times(a, b, dim) { return this.value(`${this.left(a)} * ${this.right(b, 3)}`, 2, dim, a.at.map((v, i) => v * b.at[i])); }

  div(a, b) {
    if (b.at.includes(0)) throw new Error(`${a.text} / ${b.text} divides by zero`);
    if (b.c === 1) return a;
    if ((a.zero || a.c === 0) && a.dim === b.dim) return this.constant(0);
    if (a.c !== undefined && Number.isInteger(a.c / b.c)) return this.constant(a.c / b.c);
    return this.value(`${this.left(a)} / ${this.right(b, 3)}`, 2, a.dim - b.dim, a.at.map((v, i) => v / b.at[i]));
  }

  left(a) { return a.rank < 2 ? `(${a.text})` : a.text; }
  right(b, rank) { return b.rank < rank || b.text.startsWith('-') ? `(${b.text})` : b.text; }

  /** √(a² + b² + …) of lengths. */
  norm(...parts) {
    const squares = parts.filter((p) => !p.zero).map((p) => this.times(p, p, 2));
    const sum = squares.reduce((a, b) => this.add(a, b));
    return this.value(`sqrt(${sum.text})`, 3, 1, sum.at.map(Math.sqrt));
  }

  /** The two in rising order at every tested size. */
  ordered(a, b) {
    if (a.at.every((v, i) => v <= b.at[i])) return [a, b];
    if (a.at.every((v, i) => v >= b.at[i])) return [b, a];
    return ['min', 'max'].map((f) => this.value(`${f}(${a.text}, ${b.text})`, 3, a.dim, a.at.map((v, i) => Math[f](v, b.at[i]))));
  }

  /** `source` as a value of dimension `want`, where `names` gives the values of the parameters. */
  read(source, names, want = 1) {
    const dims = new Map();
    /** The dimension of a node, null where it holds literals only and can take any. */
    const natural = (node) => {
      if (node.num !== undefined) return null;
      if (node.ref !== undefined) {
        const known = Object.hasOwn(names, node.ref) ? names[node.ref] : undefined;
        if (!known) throw new Error(`"${source}" names ${node.ref}, which is no parameter`);
        if (known.dim === undefined) throw new Error(`"${source}" uses ${node.ref}, which is no number`);
        return known.dim;
      }
      if (!dims.has(node)) dims.set(node, combined(node));
      return dims.get(node);
    };
    const combined = ({ op, a, b }) => {
      if (op === 'neg') return natural(a);
      const [p, q] = [natural(a), natural(b)];
      if (p === null && q === null) return null;
      if (op === '+' || op === '-') {
        if (p === null || q === null || p === q) return p ?? q;
        if (p === 0 || q === 0) return p === 0 ? q : p;
        throw new Error(`"${source}" adds ${DIM(p)} and ${DIM(q)}`);
      }
      if (p === 'angle' || q === 'angle') {
        if (p === 'angle' && (q === null || q === 0)) return 'angle';
        if (op === '*' && (p === null || p === 0)) return 'angle';
        if (op === '/' && p === q) return 0;
        throw new Error(`"${source}" has an angle where it has no meaning`);
      }
      return op === '*' ? (p ?? 0) + (q ?? 0) : (p ?? 0) - (q ?? 0);
    };
    const emit = (node, dim) => {
      const own = natural(node);
      // A number may stand for a length, and then it counts units of the family.
      if (own !== null && own !== dim && !(own === 0 && dim === 1)) {
        throw new Error(`"${source}" gives ${DIM(own)} where ${DIM(dim)} is needed`);
      }
      if (node.num !== undefined) {
        const n = Number(node.num);
        if (dim === 1) return this.length(n, node.num);
        if (dim === 0) return { ...this.constant(n), text: node.num };
        throw new Error(`"${source}" has a number where ${DIM(dim)} is needed`);
      }
      if (node.ref !== undefined) return own === dim ? names[node.ref] : this.times(names[node.ref], this.length(1), 1);
      const { op, a, b } = node;
      if (op === 'neg') return this.neg(emit(a, dim));
      if (op === '+' || op === '-') return this[op === '+' ? 'add' : 'sub'](emit(a, dim), emit(b, dim));
      let [p, q] = [natural(a) ?? 0, natural(b) ?? 0];
      const combine = op === '*' ? 'mul' : 'div';
      if (own !== dim && dim === 1) {
        if (op === '*' && natural(b) === null) q = 1;
        else if (p === 0) p = 1;
        else return this.times(this[combine](emit(a, p), emit(b, q)), this.length(1), 1);
      }
      return this[combine](emit(a, p), emit(b, q));
    };
    const tree = parse(source);
    const value = emit(tree, want);
    if (natural(tree) === 0 && want === 1) this.assumed.add(source);
    if (!value.at.every(Number.isFinite)) throw new Error(`"${source}" has no value, as in a division by zero`);
    return value;
  }
}
