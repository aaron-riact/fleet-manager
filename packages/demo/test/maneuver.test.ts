import { describe, expect, test } from "bun:test";
import { MOUNT_SECONDS, dropPlan, pickPlan, simulate } from "../src/trolley/maneuver.js";
import type { Tick } from "../src/trolley/maneuver.js";

const motion = { driveSpeed: 1, turnSpeed: Math.PI / 2, step: 0.2 };

// Origin Wall 1 on coalescent: the stance north of the slot, the trolley's
// long axis east-west, and the lane the robot came in on leaving west.
const originWall1 = {
  entry: { x: -1.16, y: 16.723 },
  stance: { x: -0.993, y: 16.941 },
  slot: { x: -0.993, y: 15.441 },
  axis: 0,
  onwardWest: { x: -4, y: 16.72 },
};

const wrap = (a: number) => Math.atan2(Math.sin(a), Math.cos(a));
const sameHeading = (a: number, b: number) => Math.abs(wrap(a - b)) < 0.02;

/** Every tick that moves, moves the way the robot faces. */
function expectFacesTravel(ticks: Tick[], start: { x: number; y: number }) {
  let prev = start;
  for (const t of ticks) {
    if (t.moving) {
      const heading = Math.atan2(t.y - prev.y, t.x - prev.x);
      expect(sameHeading(heading, t.theta)).toBe(true);
    }
    prev = t;
  }
}

describe("pick", () => {
  const start = { ...originWall1.entry, theta: Math.PI };
  const legs = pickPlan({
    start,
    stance: originWall1.stance,
    slot: originWall1.slot,
    axis: originWall1.axis,
    onward: originWall1.onwardWest,
  });
  const ticks = simulate(start, legs, motion);

  test("every drive faces the way it goes", () => {
    expectFacesTravel(ticks, start);
  });

  test("drives under facing the long side, then turns to the axis end toward the route", () => {
    // under the trolley heading south, from the stance north of it
    const underIndex = legs.findIndex((l) => l.kind === "drive" && l.y === originWall1.slot.y);
    const beforeUnder = legs[underIndex - 1];
    expect(beforeUnder).toMatchObject({ kind: "turn" });
    expect(sameHeading((beforeUnder as { to: number }).to, -Math.PI / 2)).toBe(true);
    // then west, where the lane leaves: not east, which it turned to before
    const turnOntoAxis = legs[underIndex + 1];
    expect(turnOntoAxis).toMatchObject({ kind: "turn" });
    expect(sameHeading((turnOntoAxis as { to: number }).to, Math.PI)).toBe(true);
  });

  test("mounts standing still at the slot, for the mount time, before moving with the trolley", () => {
    const mounting = ticks.filter((t) => t.activity === "mounting");
    expect(mounting.length * motion.step).toBeCloseTo(MOUNT_SECONDS, 5);
    for (const t of mounting) {
      expect(t.x).toBeCloseTo(originWall1.slot.x, 6);
      expect(t.y).toBeCloseTo(originWall1.slot.y, 6);
      expect(sameHeading(t.theta, Math.PI)).toBe(true);
    }
    const attach = ticks.findIndex((t) => t.event === "attach");
    const lastMount = ticks.map((t) => t.activity).lastIndexOf("mounting");
    expect(attach).toBeGreaterThan(lastMount);
    // nothing turns or drives between the start of mounting and the attach
    const firstMount = ticks.findIndex((t) => t.activity === "mounting");
    expect(ticks.slice(firstMount, attach).every((t) => !t.moving)).toBe(true);
  });

  test("drives off along the axis with the trolley", () => {
    const attach = ticks.findIndex((t) => t.event === "attach");
    const next = ticks.slice(attach + 1).find((t) => t.moving)!;
    expect(sameHeading(next.theta, Math.PI)).toBe(true);
    expect(next.x).toBeLessThan(originWall1.slot.x);
  });
});

describe("drop", () => {
  // arriving from the entry, north-west of the slot
  const start = { ...originWall1.entry, theta: Math.PI };
  const legs = dropPlan({
    start,
    slot: originWall1.slot,
    axis: originWall1.axis,
    exit: originWall1.stance,
    exitDistance: 1,
  });
  const ticks = simulate(start, legs, motion);

  test("every drive faces the way it goes", () => {
    expectFacesTravel(ticks, start);
  });

  test("drives into the slot along the long axis, from the robot's own side", () => {
    const detach = ticks.findIndex((t) => t.event === "detach");
    const lastMove = ticks.slice(0, detach).map((t) => t.moving).lastIndexOf(true);
    const into = ticks[lastMove]!;
    // the entry is west of the slot, so it lines up west and drives east
    expect(sameHeading(into.theta, 0)).toBe(true);
    expect(into.x).toBeCloseTo(originWall1.slot.x, 6);
    expect(into.y).toBeCloseTo(originWall1.slot.y, 6);
  });

  test("unmounts standing still at the slot, then turns to the long side and drives out", () => {
    const unmounting = ticks.filter((t) => t.activity === "unmounting");
    expect(unmounting.length * motion.step).toBeCloseTo(MOUNT_SECONDS, 5);
    const detach = ticks.findIndex((t) => t.event === "detach");
    expect(detach).toBeGreaterThan(ticks.map((t) => t.activity).lastIndexOf("unmounting"));
    const out = ticks.slice(detach + 1).find((t) => t.moving)!;
    // out through the long side, north toward the stance
    expect(sameHeading(out.theta, Math.PI / 2)).toBe(true);
  });

  test("after driving out it stops: no turn back toward the trolley", () => {
    // only the turn to the long side and the drive out follow the detach
    const detach = legs.findIndex((l) => l.kind === "detach");
    expect(legs.slice(detach + 1).map((l) => l.kind)).toEqual(["turn", "drive"]);
    const last = ticks[ticks.length - 1]!;
    expect(sameHeading(last.theta, Math.PI / 2)).toBe(true);
  });
});

describe("curve style", () => {
  // heading east along a lane; the slot lies ahead and to the right, and
  // must be entered heading south
  const start = { x: 0, y: 0, theta: 0 };
  const slot = { x: 3, y: -1.5 };
  const stance = { x: 3, y: -0.5 };

  test("approaches the slot in one curve, facing along it, and arrives on the heading", () => {
    const legs = pickPlan({ start, stance, slot, axis: 0, style: "curve" });
    const mountAt = legs.findIndex((l) => l.kind === "dwell");
    // one curve to the slot, then only the turn onto the axis before mounting
    expect(legs.slice(0, mountAt).map((l) => l.kind)).toEqual(["curve", "turn"]);
    const ticks = simulate(start, legs, motion);
    const curveTicks = ticks.slice(0, ticks.findIndex((t) => !t.moving));
    let prev = { x: start.x, y: start.y };
    for (const t of curveTicks) {
      const heading = Math.atan2(t.y - prev.y, t.x - prev.x);
      // along the curve, within a tick's worth of bend
      expect(Math.abs(wrap(heading - t.theta))).toBeLessThan(0.15);
      prev = t;
    }
    const arrived = curveTicks[curveTicks.length - 1]!;
    expect(arrived.x).toBeCloseTo(slot.x, 6);
    expect(arrived.y).toBeCloseTo(slot.y, 6);
    expect(Math.abs(wrap(arrived.theta + Math.PI / 2))).toBeLessThan(0.15);
    // no stop to turn on the spot on the way in
    expect(curveTicks.every((t) => t.moving)).toBe(true);
  });

  test("a drop curves onto the long axis and still unmounts standing still", () => {
    const legs = dropPlan({ start, slot, axis: Math.PI / 2, exit: stance, exitDistance: 1, style: "curve" });
    expect(legs[0]?.kind).toBe("curve");
    const ticks = simulate(start, legs, motion);
    const unmounting = ticks.filter((t) => t.activity === "unmounting");
    expect(unmounting.length * motion.step).toBeCloseTo(MOUNT_SECONDS, 5);
    for (const t of unmounting) expect(Math.abs(wrap(t.theta + Math.PI / 2))).toBeLessThan(0.15);
  });

  test("falls back to pivoting when the slot is behind the robot", () => {
    // Origin Wall 1: arriving west-bound, the slot lies behind and to the left
    const legs = pickPlan({
      start: { ...originWall1.entry, theta: Math.PI },
      stance: originWall1.stance,
      slot: originWall1.slot,
      axis: 0,
      style: "curve",
    });
    expect(legs.some((l) => l.kind === "curve")).toBe(false);
    expect(legs[0]?.kind).toBe("turn");
  });

  test("falls back to pivoting when the curve would turn too tight", () => {
    // half a metre ahead, and must arrive at right angles
    const legs = pickPlan({ start, stance: { x: 0.5, y: 0.5 }, slot: { x: 0.5, y: 0 }, axis: 0, style: "curve" });
    expect(legs.some((l) => l.kind === "curve")).toBe(false);
  });
});
