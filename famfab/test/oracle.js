/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

/**
 * What a FamFab family describes, worked out from the JSON with no code of the converter: for an element at given sizes
 * the points that bound it and whether a point lies in it. It follows the FamFab generator. Lengths are in family units.
 * For test fixtures only: expressions run as JavaScript.
 */

const scope = (family, sizes) => Object.fromEntries(family.parameters.map((p) => [p.name.replaceAll(' ', '_'), sizes[p.name] ?? p.default_value]));
const add = (a, b, k = 1) => [a[0] + b[0] * k, a[1] + b[1] * k];
const dot = (a, b) => a[0] * b[0] + a[1] * b[1];
const unit = (a) => { const l = Math.hypot(...a); return [a[0] / l, a[1] / l]; };
const CIRCLE = Array.from({ length: 4096 }, (_, i) => [Math.cos(i * Math.PI / 2048), Math.sin(i * Math.PI / 2048)]);

export function oracle(family, geom, sizes = {}) {
  const names = scope(family, sizes);
  const E = (x) => new Function(...Object.keys(names), `return (${x});`)(...Object.values(names));
  const P = ({ u, v }) => [E(u), E(v)];
  const plane = family.reference_planes.find((p) => p.name.toLowerCase() === geom.sketch_plane.toLowerCase());
  const offset = E(plane.offset);
  const world = { x: ([u, v], n) => [n + offset, u, v], y: ([u, v], n) => [u, n + offset, v], z: ([u, v], n) => [u, v, n + offset] }[plane.direction];
  const local = { x: ([x, y, z]) => [[y, z], x - offset], y: ([x, y, z]) => [[x, z], y - offset], z: ([x, y, z]) => [[x, y], z - offset] }[plane.direction];

  const outline = (s) => {
    switch (s.shape) {
      case 'rectangle': { const [u, v] = P(s.origin); const [w, h] = [E(s.width), E(s.height)]; return [[u, v], [u + w, v], [u + w, v + h], [u, v + h]]; }
      case 'circle': { const [c, r] = [P(s.center), E(s.radius)]; return CIRCLE.map((d) => add(c, d, r)); }
      case 'l_shape': {
        const [u, v] = P(s.origin);
        const [W, H, h, t] = [s.overall_width, s.overall_height, s.horizontal_leg_thickness, s.vertical_leg_thickness].map(E);
        return [[u, v], [u + W, v], [u + W, v + h], [u + t, v + h], [u + t, v + H], [u, v + H]];
      }
      default: return s.vertices.map(P);
    }
  };
  const within = (points, [x, y]) => points.reduce((inside, [ax, ay], i) => {
    const [bx, by] = points[(i + 1) % points.length];
    return (ay > y) !== (by > y) && x < ax + (y - ay) * (bx - ax) / (by - ay) ? !inside : inside;
  }, false);

  if (geom.type === 'extrusion') {
    const points = outline(geom.profile);
    const ends = [E(geom.extrusion_start), E(geom.extrusion_end)].sort((a, b) => a - b);
    return {
      points: ends.flatMap((n) => points.map((p) => world(p, n))),
      inside: (at) => { const [p, n] = local(at); return n > ends[0] && n < ends[1] && within(points, p); },
    };
  }

  if (geom.type === 'blend') {
    const [a, b] = [geom.bottom_profile, geom.top_profile];
    const [na, nb] = [E(geom.bottom_offset), E(geom.top_offset)];
    if (a.shape === 'circle' && E(a.radius) === E(b.radius) && Math.hypot(...add(P(a.center), P(b.center), -1)) > 0) {
      // CreateBlendAsSweep: a cylinder along the line between the centers, its ends square to it.
      const [from, to, r] = [world(P(a.center), na), world(P(b.center), nb), E(a.radius)];
      const along = to.map((x, i) => x - from[i]);
      const length = Math.hypot(...along);
      const t = along.map((x) => x / length);
      // How far a circle square to t reaches along each axis.
      const reach = t.map((x) => r * Math.sqrt(1 - x * x));
      return {
        points: [from, to].flatMap((c) => [1, -1].map((s) => c.map((x, i) => x + s * reach[i]))),
        inside: (at) => {
          const d = at.map((x, i) => x - from[i]);
          const s = d.reduce((sum, x, i) => sum + x * t[i], 0);
          return s > 0 && s < length && Math.hypot(...d.map((x, i) => x - s * t[i])) < r;
        },
      };
    }
    const [pa, pb] = [outline(a), outline(b)];
    return {
      points: [...pa.map((p) => world(p, na)), ...pb.map((p) => world(p, nb))],
      inside: (at) => {
        const [p, n] = local(at);
        const s = (n - na) / (nb - na);
        return s > 0 && s < 1 && within(pa.map((q, i) => add(q, add(pb[i], q, -1), s)), p);
      },
    };
  }

  // A sweep. `side` is tangent × normal in the plane, for the v of the profile; its u is the normal.
  const side = ([u, v]) => (plane.direction === 'y' ? [-v, u] : [v, -u]);
  let before;
  const path = geom.path.segments.map((s) => {
    const [a, b] = [P(s.start), P(s.end)];
    if (s.segment_type === 'line') { before = unit(add(b, a, -1)); return { a, b, t: before }; }
    const c = P(s.center);
    const r = Math.hypot(...add(a, c, -1));
    const angle = (p) => Math.atan2(p[1] - c[1], p[0] - c[0]);
    const first = [-(a[1] - c[1]) / r, (a[0] - c[0]) / r];
    const sense = dot(first, before ?? first) >= 0 ? 1 : -1;
    const whole = ((angle(b) - angle(a)) * sense + 4 * Math.PI) % (2 * Math.PI);
    const radial = unit(add(b, c, -1));
    before = [-radial[1] * sense, radial[0] * sense];
    return { c, r, sense, whole, from: angle(a), past: (p) => ((angle(p) - angle(a)) * sense + 4 * Math.PI) % (2 * Math.PI) };
  });
  const closed = path.every((s) => s.t) && Math.hypot(...add(path[0].a, path.at(-1).b, -1)) < 1e-9;
  const profile = outline(geom.profile);
  const [lo, hi] = [Math.min(...profile.map((p) => p[1])), Math.max(...profile.map((p) => p[1]))];
  const neighbour = (k) => (closed ? path.at(k % path.length) : path[k])?.t;
  const points = path.flatMap((s, k) => {
    if (!s.t) {
      const k2 = (plane.direction === 'y' ? -1 : 1) * s.sense;
      return Array.from({ length: 721 }, (_, i) => s.from + s.sense * s.whole * i / 720)
        .flatMap((a) => profile.filter((_, i) => profile.length < 9 || i % 64 === 0).map(([n, v]) => world(add(s.c, [Math.cos(a), Math.sin(a)], s.r + k2 * v), n)));
    }
    return [[s.a, k ? neighbour(k - 1) : closed ? path.at(-1).t : undefined], [s.b, neighbour(k + 1)]].flatMap(([p, other]) => profile.map(([n, v]) => {
      const edge = add(p, side(s.t), v);
      // Where the two offset lines cross.
      const cross = other ? s.t[0] * other[1] - s.t[1] * other[0] : 0;
      if (Math.abs(cross) < 1e-9) return world(edge, n);
      const d = add(add(p, side(other), v), edge, -1);
      return world(add(edge, s.t, (d[0] * other[1] - d[1] * other[0]) / cross), n);
    }));
  });
  return {
    points,
    inside: (at) => {
      const [p, n] = local(at);
      return path.some((s, k) => {
        if (!s.t) return s.past(p) < s.whole && within(profile, [n, (Math.hypot(...add(p, s.c, -1)) - s.r) * (plane.direction === 'y' ? -1 : 1) * s.sense]);
        const v = dot(add(p, s.a, -1), side(s.t));
        if (v < lo || v > hi || !within(profile, [n, v])) return false;
        const [prior, next] = [k ? neighbour(k - 1) : closed ? path.at(-1).t : undefined, neighbour(k + 1)];
        return dot(add(p, s.a, -1), add(prior ?? s.t, s.t)) > 0 && dot(add(p, s.b, -1), add(next ?? s.t, s.t)) < 0;
      });
    },
  };
}

/** Whether `at`, in metres, is in baked meshes, by the crossings of a ray in an odd direction. */
export function inMeshes(meshes, at) {
  const ray = [0.5377, 0.3121, 0.7832];
  let count = 0;
  for (const { positions: p, indices } of meshes) {
    for (let i = 0; i < indices.length; i += 3) {
      const corner = (k) => [0, 1, 2].map((j) => p[indices[i + k] * 3 + j] - at[j]);
      const [a, b, c] = [corner(0), corner(1), corner(2)];
      const det = (x, y, z) => x[0] * (y[1] * z[2] - y[2] * z[1]) - x[1] * (y[0] * z[2] - y[2] * z[0]) + x[2] * (y[0] * z[1] - y[1] * z[0]);
      const s = [det(ray, a, b), det(ray, b, c), det(ray, c, a)].map(Math.sign);
      if (s[0] !== s[1] || s[1] !== s[2] || !s[0]) continue;
      // The ray meets the plane of the triangle ahead of the point.
      if (Math.sign(det(a, b, c)) === s[0]) count += s[0];
    }
  }
  return count !== 0;
}
