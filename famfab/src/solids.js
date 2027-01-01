/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

/**
 * FamFab geometry elements as ifcx-param ops.
 *
 * An element gives pieces. A piece has `render(id, common, past)`, which returns its ops with the one that stands for it
 * last, and `ends`, the axes along which it can run past a face: `past` holds `[axis, 0 | 1]` pairs, 0 for the low end.
 * The coordinates are those of a sketch plane: u and v in it, n along its normal.
 */

import { EPS } from './expr.js';

/** The world axes of u, v and n. On a y plane u × v is -n, so its frame is left-handed. */
const AXES = { x: [1, 2, 0], y: [0, 2, 1], z: [0, 1, 2] };
const LETTERS = ['x', 'y', 'z'];
const handed = (direction) => (direction === 'y' ? -1 : 1);

const list = (values) => `= [${values.map((v) => v.text).join(', ')}]`;
const near = (a, b) => Math.abs(a - b) < EPS;

/** `geom` on `plane`, `{ direction, offset }`, as pieces. `read` takes an expression, `hoist` names a long value. */
export function pieces(geom, { V, plane, read, hoist }) {
  const { direction, offset } = plane;
  const axes = AXES[direction];
  const expr = (source) => read(source);
  const point = ({ u, v }) => [expr(u), expr(v)];
  const num = (n) => V.constant(n);
  const every = (test) => Array.from({ length: V.sizes }, (_, i) => i).every(test);

  const world = (u, v, n, at = axes) => {
    const out = [];
    [u, v, n].forEach((value, i) => { out[at[i]] = value; });
    return out;
  };
  const thick = (lo, hi, what) => {
    if (!every((i) => hi.at[i] - lo.at[i] > 1e-6)) throw new Error(`its ${what} is zero or less`);
  };

  /** A box from its interval along each world axis. */
  const box = (intervals) => {
    intervals.forEach(([lo, hi], i) => thick(lo, hi, `size along ${LETTERS[i]}`));
    return {
      box: true, ends: [0, 1, 2],
      render: (id, common, past = []) => [{
        id, op: 'block', ...common,
        ...Object.fromEntries(intervals.map(([lo, hi], axis) => [LETTERS[axis], [
          `= ${(past.some(([a, end]) => a === axis && end === 0) ? V.sub(lo, V.millimetre) : lo).text}`,
          `= ${(past.some(([a, end]) => a === axis && end === 1) ? V.add(hi, V.millimetre) : hi).text}`,
        ]])),
      }],
    };
  };

  /** `profile` extruded along the normal of a plane of `dir`, between two offsets from `base`. */
  const prism = (dir, base, [lo, hi], profile) => {
    thick(lo, hi, 'extrusion');
    const axis = AXES[dir][2];
    return {
      ends: [axis],
      render: (id, common, past = []) => {
        const from = past.some(([, end]) => end === 0) ? V.sub(lo, V.millimetre) : lo;
        const to = past.some(([, end]) => end === 1) ? V.add(hi, V.millimetre) : hi;
        // The frame of a y plane looks back along the extrusion, so that z stays up.
        const start = V.add(base, dir === 'y' ? to : from);
        const turn = { x: { axis: '= [1, 0, 0]', refDirection: '= [0, 1, 0]' }, y: { axis: '= [0, -1, 0]', refDirection: '= [1, 0, 0]' }, z: {} }[dir];
        return [{ id, op: 'extrude', ...common, at: { origin: list(world(V.zero, V.zero, start, AXES[dir])), ...turn }, profile, depth: `= ${V.sub(to, from).text}` }];
      },
    };
  };
  const raw = (op) => ({ ends: [], render: (id, common) => [{ id, ...op, ...common }] });
  const polygon = (points) => ({ op: 'polygon', points: `= [${points.map(([u, v]) => `[${u.text}, ${v.text}]`).join(', ')}]` });
  const circle = (radius, [u, v]) => ({ op: 'circle', radius: `= ${radius.text}`, ...(!(u.zero && v.zero) && { origin: list([u, v]) }) });

  const rectangle = ({ origin, width, height }) => {
    const [u, v] = point(origin);
    return [V.ordered(u, V.add(u, expr(width))), V.ordered(v, V.add(v, expr(height)))];
  };

  // Extrusion

  const extrusion = () => {
    const { profile } = geom;
    const between = V.ordered(expr(geom.extrusion_start), expr(geom.extrusion_end));
    const along = between.map((end) => V.add(offset, end));
    switch (profile.shape) {
      case 'rectangle': {
        const [u, v] = rectangle(profile);
        return [box(world(u, v, along))];
      }
      case 'circle':
        return [prism(direction, offset, between, circle(expr(profile.radius), point(profile.center)))];
      case 'l_shape': {
        const [u, v] = point(profile.origin);
        const [right, top] = [V.add(u, expr(profile.overall_width)), V.add(v, expr(profile.overall_height))];
        const [inner, step] = [V.add(u, expr(profile.vertical_leg_thickness)), V.add(v, expr(profile.horizontal_leg_thickness))];
        return [prism(direction, offset, between, polygon([[u, v], [right, v], [right, step], [inner, step], [inner, top], [u, top]]))];
      }
      case 'custom':
        return [prism(direction, offset, between, polygon(profile.vertices.map(point)))];
      default:
        throw new Error(`the profile shape "${profile.shape}" is unknown`);
    }
  };

  // Sweep

  /** The unit vector of (du, dv) and its length, with plain numbers where it lies along an axis. */
  const unit = ([du, dv], what) => {
    if (every((i) => near(du.at[i], 0) && near(dv.at[i], 0))) throw new Error(`${what} has no length`);
    for (const [along, across, swap] of [[du, dv, false], [dv, du, true]]) {
      if (!every((i) => near(across.at[i], 0))) continue;
      const sign = [1, -1].find((s) => every((i) => along.at[i] * s > EPS));
      if (!sign) continue;
      const t = [num(sign), num(0)];
      return { t: swap ? t.reverse() : t, length: sign > 0 ? along : V.neg(along) };
    }
    const length = hoist('Length', V.norm(du, dv));
    if (!every((i) => length.at[i] > EPS)) throw new Error(`${what} has no length`);
    return { t: [hoist('U', V.div(du, length)), hoist('V', V.div(dv, length))], length };
  };
  const minus = (a, b) => [V.sub(a[0], b[0]), V.sub(a[1], b[1])];
  const numbers = (pair, i) => pair.map((v) => v.at[i]);
  const dot = (a, b) => a[0] * b[0] + a[1] * b[1];

  /**
   * Whether the arc turns from u to v and by how much, at size `i`. FamFab takes the one of the two arcs that goes on
   * from the tangent `before`, as its ComputeArcPassThrough does, and without one the arc that starts from u to v.
   */
  const turn = (i, start, end, before) => {
    const [a, b] = [numbers(start, i), numbers(end, i)];
    const radius = Math.hypot(...a);
    const middle = [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];
    const reach = Math.hypot(...middle);
    const chord = [b[0] - a[0], b[1] - a[1]];
    const out = reach < 0.001 ? [-chord[1], chord[0]].map((x) => x / Math.hypot(...chord)) : middle.map((x) => x / reach);
    const forward = [-a[1], a[0]];
    const side = dot(forward, [out[0] * radius - a[0], out[1] * radius - a[1]]) >= 0 ? 1 : -1;
    const through = dot(forward, before ?? forward) * side >= 0 ? out : out.map((x) => -x);
    const angle = (p) => { const t = Math.atan2(a[0] * p[1] - a[1] * p[0], dot(a, p)); return t < 0 ? t + 2 * Math.PI : t; };
    const whole = angle(b);
    return angle(through) < whole ? { sense: 1, angle: whole } : { sense: -1, angle: 2 * Math.PI - whole };
  };

  /** The angle of an arc as text: a literal where it is the same whole number of degrees at every size. */
  const angleText = (start, end, sense, angles) => {
    const degrees = Math.round(angles[0] * 180 / Math.PI);
    if (angles.every((a) => near(a, degrees * Math.PI / 180))) return `= ${degrees} deg`;
    const cross = [V.times(start[0], end[1], 2), V.times(start[1], end[0], 2)];
    if (sense < 0) cross.reverse();
    const inner = `atan2(${V.sub(...cross).text}, ${V.add(V.times(start[0], end[0], 2), V.times(start[1], end[1], 2)).text})`;
    if (angles.every((a) => a < Math.PI)) return `= ${inner}`;
    if (angles.every((a) => a > Math.PI)) return `= ${inner} + 360 deg`;
    throw new Error('an arc of its path passes 180 degrees as the size changes');
  };

  const pathOf = () => {
    if (!geom.path.segments.length) throw new Error('its path has no segments');
    const segments = geom.path.segments.map((segment) => ({ ...segment, start: point(segment.start), end: point(segment.end) }));
    const meets = (a, b) => every((i) => near(a[0].at[i], b[0].at[i]) && near(a[1].at[i], b[1].at[i]));
    segments.forEach((segment, k) => {
      const before = segments[k - 1];
      if (before && !meets(before.end, segment.start)) throw new Error(`segment ${k + 1} of its path does not start where segment ${k} ends`);
      if (segment.segment_type === 'line') {
        Object.assign(segment, unit(minus(segment.end, segment.start), `segment ${k + 1} of its path`));
        segment.leaves = segment.arrives = Array.from({ length: V.sizes }, (_, i) => numbers(segment.t, i));
        return;
      }
      if (segment.segment_type !== 'arc') throw new Error(`the path segment type "${segment.segment_type}" is unknown`);
      const center = point(segment.center);
      const [from, to] = [minus(segment.start, center), minus(segment.end, center)];
      const { t: radial, length: radius } = unit(from, `the radius of segment ${k + 1}`);
      if (meets(segment.start, segment.end)) throw new Error(`arc ${k + 1} of its path ends where it starts`);
      if (!every((i) => Math.abs(Math.hypot(...numbers(to, i)) - radius.at[i]) < 1e-6 * radius.at[i])) {
        throw new Error(`the two ends of arc ${k + 1} are not at one distance from its center`);
      }
      const turns = Array.from({ length: V.sizes }, (_, i) => turn(i, from, to, before?.arrives[i]));
      const { sense } = turns[0];
      if (turns.some((t) => t.sense !== sense)) throw new Error(`arc ${k + 1} turns the other way as the size changes`);
      const tangent = (pair) => (_, i) => { const [x, y] = numbers(pair, i); const r = Math.hypot(x, y) * sense; return [-y / r, x / r]; };
      Object.assign(segment, {
        center, radial, radius, sense, angle: angleText(from, to, sense, turns.map((t) => t.angle)),
        leaves: turns.map(tangent(from)), arrives: turns.map(tangent(to)),
      });
    });
    const smooth = (a, b) => every((i) => dot(a.arrives[i], b.leaves[i]) > 1 - EPS);
    return { segments, smooth, closed: segments.length > 1 && meets(segments.at(-1).end, segments[0].start) };
  };

  /** A profile turned about the normal through the center of an arc. Its own axes are the radius and the axis. */
  const arc = ({ center, radial, sense, angle }, profile) => raw({
    op: 'revolve',
    at: {
      origin: list(world(...center, offset)),
      axis: list(world(V.mul(num(sense), radial[1]), V.mul(num(-sense), radial[0]), num(0))),
      refDirection: list(world(...radial, num(0))),
    },
    profile, angle,
  });

  const sweep = () => {
    const { profile } = geom;
    const { segments, smooth, closed } = pathOf();
    const hand = handed(direction);
    /** FamFab lays the u of a profile along the normal and its v along tangent × normal: this is that side. */
    const side = ({ t }) => [V.mul(num(hand), t[1]), V.mul(num(-hand), t[0])];
    const shifted = (p, d, m) => [V.add(p[0], V.mul(d, m[0])), V.add(p[1], V.mul(d, m[1]))];
    const isLine = (s) => s?.segment_type === 'line';
    const corner = (a, b, k) => { if (!smooth(a, b)) throw new Error(`its path has a corner after segment ${k + 1}, where only a rectangle between two lines can be mitred`); };
    const pairs = segments.map((segment, k) => [segment, segments[k + 1] ?? (closed ? segments[0] : undefined), k]).filter(([, next]) => next);

    if (profile.shape === 'circle') {
      pairs.forEach(([a, b, k]) => corner(a, b, k));
      const [along, across] = point(profile.center);
      const radius = expr(profile.radius);
      return segments.map((segment) => {
        if (!isLine(segment)) {
          const k = num(hand * segment.sense);
          const reach = V.add(segment.radius, V.mul(k, across));
          if (!every((i) => reach.at[i] - radius.at[i] > -EPS)) throw new Error('its profile reaches past the center of an arc');
          return arc(segment, circle(radius, [reach, V.mul(k, along)]));
        }
        const start = shifted(segment.start, across, side(segment));
        return raw({
          op: 'extrude',
          at: { origin: list(world(...start, V.add(offset, along))), axis: list(world(...segment.t, num(0))), refDirection: list(world(num(0), num(0), num(1))) },
          profile: circle(radius, [V.zero, V.zero]), depth: `= ${segment.length.text}`,
        });
      });
    }
    if (profile.shape !== 'rectangle') throw new Error(`a sweep of the profile shape "${profile.shape}" has no exact equivalent`);

    const [along, across] = rectangle(profile);
    /** Where the two edges of the profile pass the end of segment `a` and the start of `b`. */
    const joint = (p, a, b) => {
      const [r, q] = [a ?? b, b ?? a].map(side);
      if (!a || !b) return across.map((d) => shifted(p, d, r));
      const open = V.add(num(1), V.add(V.mul(r[0], q[0]), V.mul(r[1], q[1])));
      if (!every((i) => open.at[i] > 1e-6)) throw new Error('its path turns back on itself');
      const mitre = [0, 1].map((i) => V.div(V.add(r[i], q[i]), open));
      return across.map((d) => shifted(p, d, mitre));
    };
    pairs.forEach(([a, b, k]) => { if (!(isLine(a) && isLine(b))) corner(a, b, k); });
    const before = (k) => { const s = segments[k - 1] ?? (closed ? segments.at(-1) : undefined); return isLine(s) ? s : undefined; };
    const after = (k) => { const s = segments[k + 1] ?? (closed ? segments[0] : undefined); return isLine(s) ? s : undefined; };
    /** The corners of a line segment, both of whose edges have to run on along it: a mitre can eat up a short one. */
    const strip = (segment, k) => {
      const [a, b] = [joint(segment.start, before(k), segment), joint(segment.end, segment, after(k))];
      for (const edge of [0, 1]) {
        if (!every((i) => dot(numbers(minus(b[edge], a[edge]), i), numbers(segment.t, i)) > 1e-6)) {
          throw new Error(`its profile reaches further to the side than segment ${k + 1} of its path leaves room for`);
        }
      }
      return [a, b];
    };
    if (!closed && segments.every(isLine)) {
      const strips = segments.map(strip);
      const joints = [strips[0][0], ...strips.map(([, b]) => b)];
      return [prism(direction, offset, along, polygon([...joints.map(([a]) => a), ...joints.map(([, b]) => b).reverse()]))];
    }
    return segments.map((segment, k) => {
      if (isLine(segment)) {
        const [a, b] = strip(segment, k);
        return prism(direction, offset, along, polygon([a[0], b[0], b[1], a[1]]));
      }
      const s = num(hand * segment.sense);
      const reach = V.ordered(...across.map((d) => V.add(segment.radius, V.mul(s, d))));
      if (!every((i) => reach[0].at[i] > -EPS)) throw new Error('its profile reaches past the center of an arc');
      if (every((i) => near(reach[0].at[i], 0))) reach[0] = V.zero;
      const [lo, hi] = along.map((n) => V.mul(s, n));
      return arc(segment, polygon([[reach[0], lo], [reach[1], lo], [reach[1], hi], [reach[0], hi]]));
    });
  };

  // Blend

  const blend = () => {
    let [bottom, top] = [geom.bottom_profile, geom.top_profile];
    let [from, to] = [expr(geom.bottom_offset), expr(geom.top_offset)];
    if (every((i) => from.at[i] > to.at[i])) [bottom, top, from, to] = [top, bottom, to, from];
    thick(from, to, 'height');
    const shapes = `${bottom.shape} to ${top.shape}`;
    if (shapes === 'circle to circle') return roundBlend(bottom, top, from, to);
    if (shapes === 'rectangle to rectangle') return squareBlend(rectangle(bottom), rectangle(top), from, to);
    throw new Error(`a blend from ${shapes} has no exact equivalent`);
  };

  const roundBlend = (bottom, top, from, to) => {
    const centers = [point(bottom.center), point(top.center)];
    const radii = [expr(bottom.radius), expr(top.radius)];
    const same = (a, b) => every((i) => near(a.at[i], b.at[i]));
    if (same(centers[0][0], centers[1][0]) && same(centers[0][1], centers[1][1])) {
      const section = [[V.zero, from]];
      [[radii[0], from], [radii[1], to]].forEach(([r, n]) => { if (!every((i) => near(r.at[i], 0))) section.push([r, n]); });
      section.push([V.zero, to]);
      return [raw({
        op: 'revolve',
        at: {
          origin: list(world(...centers[0], offset)),
          // u × n, so that the axis of the revolve is the normal.
          axis: list(world(num(0), num(-handed(direction)), num(0))), refDirection: list(world(num(1), num(0), num(0))),
        },
        profile: polygon(section), angle: '= 360 deg',
      })];
    }
    if (!same(...radii)) throw new Error('a blend between circles that differ in radius and in center has no exact equivalent');
    const [du, dv] = minus(centers[1], centers[0]);
    const rise = V.sub(to, from);
    const ratio = (d) => (d.zero ? num(0) : V.div(d, V.length(1)));
    return [{
      ...raw({
        op: 'extrude',
        at: {
          origin: list(world(...centers[0], V.add(offset, from))),
          axis: list(world(ratio(du), ratio(dv), ratio(rise))), refDirection: list(world(ratio(rise), num(0), V.neg(ratio(du)))),
        },
        profile: circle(radii[0], [V.zero, V.zero]), depth: `= ${V.norm(du, dv, rise).text}`,
      }),
      note: 'its ends are square to its axis, as the FamFab generator makes them, and not parallel to the sketch plane',
    }];
  };

  /** Between two rectangles lies what two prisms share, one tapered along u and one along v. */
  const squareBlend = (bottom, top, from, to) => {
    for (const [lo, hi] of [...bottom, ...top]) thick(lo, hi, 'width or height at one end');
    const same = (a, b) => every((i) => near(a.at[i], b.at[i]));
    const tapers = [0, 1].map((k) => !(same(bottom[k][0], top[k][0]) && same(bottom[k][1], top[k][1])));
    const along = [from, to].map((end) => V.add(offset, end));
    if (!tapers[0] && !tapers[1]) return [box(world(...bottom, along))];
    /** A prism across axis `k`, its outline given in that axis and n. */
    const across = (k, between, outline) => {
      const other = 1 - k;
      const dir = LETTERS[axes[other]];
      const [first] = AXES[dir];
      return prism(dir, V.zero, between, polygon(outline.map(([side, n]) => (first === axes[k] ? [side, n] : [n, side]))));
    };
    const main = tapers[0] ? 0 : 1;
    const other = 1 - main;
    const reach = [V.ordered(bottom[other][0], top[other][0])[0], V.ordered(bottom[other][1], top[other][1])[1]];
    const body = across(main, reach, [[bottom[main][0], along[0]], [bottom[main][1], along[0]], [top[main][1], along[1]], [top[main][0], along[1]]]);
    if (!tapers[other]) return [body];

    const mm = V.millimetre;
    const wide = [V.sub(V.ordered(bottom[main][0], top[main][0])[0], mm), V.add(V.ordered(bottom[main][1], top[main][1])[1], mm)];
    const rise = V.sub(to, from);
    const wedges = [0, 1].filter((end) => !same(bottom[other][end], top[other][end])).map((end) => {
      const [low, high] = [bottom[other][end], top[other][end]];
      // Each wedge runs 1 mm past the body on every side but its slope, which goes on in its own line.
      const step = hoist('Slope', V.mul(V.div(V.sub(high, low), rise), mm));
      const ends = [[V.sub(low, step), V.sub(along[0], mm)], [V.add(high, step), V.add(along[1], mm)]];
      const edge = V.ordered(ends[0][0], ends[1][0])[end];
      const outside = end ? V.add(edge, mm) : V.sub(edge, mm);
      return across(other, wide, [...ends, [outside, ends[1][1]], [outside, ends[0][1]]]);
    });
    return [{
      ends: [],
      render: (id, common) => [
        // No id made from a name has an underscore.
        ...body.render(`${id}_body`), ...wedges.flatMap((wedge, k) => wedge.render(`${id}_wedge${k + 1}`)),
        { id, op: 'difference', ...common, of: [`${id}_body`, ...wedges.map((_, k) => `${id}_wedge${k + 1}`)] },
      ],
    }];
  };

  const make = { extrusion, sweep, blend }[geom.type];
  if (!make) throw new Error(`the geometry type "${geom.type}" is unknown`);
  return make();
}
