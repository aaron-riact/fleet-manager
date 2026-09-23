/**
 * Trolley pick and drop maneuvers as plans of legs, built from the robot's
 * pose and the station geometry. Pure, tested: the adapter only executes.
 *
 * The plans follow a vehicle's physics:
 *
 *   - every drive faces the way it goes: a turn on the spot comes first
 *   - the robot only mounts or unmounts standing still at the slot, and
 *     that takes time, not an instant
 *
 * Pick: face the trolley's long side, drive underneath, turn onto its long
 * axis (the end toward the route), mount, drive off along the axis.
 * Drop, the reverse: reach a point on the long axis, drive into the slot
 * along it, unmount, turn to the long side, drive out from underneath. That
 * is all: whatever it does next turns it as it needs.
 */

export type Leg =
  | { kind: "turn"; to: number }
  | { kind: "drive"; x: number; y: number }
  | { kind: "dwell"; seconds: number; activity: TrolleyActivity }
  | { kind: "attach" }
  | { kind: "detach" };

/** What the robot is doing to its trolley while it stands still. */
export type TrolleyActivity = "mounting" | "unmounting";

export interface Pose {
  x: number;
  y: number;
  theta: number;
}

export interface Point {
  x: number;
  y: number;
}

/** Seconds to lift a trolley onto the robot, or set it down. */
export const MOUNT_SECONDS = 3;
/** How far along the long axis the robot drives off (pick) or lines up (drop). */
export const AXIS_CLEARANCE_M = 1;

const bearing = (from: Point, to: Point) => Math.atan2(to.y - from.y, to.x - from.x);
const distance = (from: Point, to: Point) => Math.hypot(to.x - from.x, to.y - from.y);
const along = (from: Point, theta: number, d: number): Point => ({
  x: from.x + Math.cos(theta) * d,
  y: from.y + Math.sin(theta) * d,
});

/** Absolute angle between two headings, in [0, π]. */
function angleBetween(a: number, b: number): number {
  const d = Math.abs((((b - a) % (2 * Math.PI)) + 3 * Math.PI) % (2 * Math.PI) - Math.PI);
  return d;
}

/** Of the long axis's two directions, the one nearer `toward`. */
export function axisEndToward(axis: number, toward: number): number {
  return angleBetween(axis, toward) <= angleBetween(axis + Math.PI, toward) ? axis : axis + Math.PI;
}

/** Turn to face `to`, then drive there. Nothing when already there. */
function driveTo(legs: Leg[], from: Point, to: Point): void {
  if (distance(from, to) < 1e-6) return;
  legs.push({ kind: "turn", to: bearing(from, to) });
  legs.push({ kind: "drive", x: to.x, y: to.y });
}

export interface PickInput {
  start: Pose;
  /** Where the robot stands facing the trolley's long side. */
  stance: Point;
  /** Trolley slot centre. */
  slot: Point;
  /** Trolley long axis, either direction. */
  axis: number;
  /** Next place on the route, when there is one; the drive-off faces it. */
  onward?: Point;
}

export function pickPlan({ start, stance, slot, axis, onward }: PickInput): Leg[] {
  const legs: Leg[] = [];
  driveTo(legs, start, stance);
  // facing the long side, straight under the trolley
  driveTo(legs, stance, slot);
  // onto the long axis, the end toward the route (or the smaller turn)
  const underHeading = distance(stance, slot) < 1e-6 ? start.theta : bearing(stance, slot);
  const end = axisEndToward(axis, onward === undefined ? underHeading : bearing(slot, onward));
  legs.push({ kind: "turn", to: end });
  legs.push({ kind: "dwell", seconds: MOUNT_SECONDS, activity: "mounting" });
  legs.push({ kind: "attach" });
  const off = along(slot, end, AXIS_CLEARANCE_M);
  legs.push({ kind: "drive", x: off.x, y: off.y });
  if (onward !== undefined && distance(off, onward) > 1e-6) legs.push({ kind: "turn", to: bearing(off, onward) });
  return legs;
}

export interface DropInput {
  start: Pose;
  /** Trolley slot centre. */
  slot: Point;
  /** Long axis the trolley parks on, either direction. */
  axis: number;
  /** Where the robot leaves to, off the long side (the pick stance). */
  exit: Point;
  /** How far toward the exit it drives out. */
  exitDistance: number;
}

export function dropPlan({ start, slot, axis, exit, exitDistance }: DropInput): Leg[] {
  const legs: Leg[] = [];
  // line up on the long axis from the robot's own side of the slot
  const side = axisEndToward(axis, distance(start, slot) < 1e-6 ? start.theta : bearing(slot, start));
  const lineUp = along(slot, side, AXIS_CLEARANCE_M);
  driveTo(legs, start, lineUp);
  driveTo(legs, lineUp, slot);
  legs.push({ kind: "dwell", seconds: MOUNT_SECONDS, activity: "unmounting" });
  legs.push({ kind: "detach" });
  // turn to the long side and drive out from underneath
  const out = bearing(slot, exit);
  const clear = along(slot, out, exitDistance);
  legs.push({ kind: "turn", to: out });
  if (exitDistance > 1e-6) legs.push({ kind: "drive", x: clear.x, y: clear.y });
  return legs;
}

/** Shortest signed turn from `from` to `to` (radians, wrapped to ±π). */
export function shortTurn(from: number, to: number): number {
  let d = (to - from) % (2 * Math.PI);
  if (d > Math.PI) d -= 2 * Math.PI;
  if (d < -Math.PI) d += 2 * Math.PI;
  return d;
}

export interface Motion {
  /** Metres per second while driving. */
  driveSpeed: number;
  /** Radians per second while turning on the spot. */
  turnSpeed: number;
  /** Seconds per tick. */
  step: number;
}

export interface Tick extends Pose {
  /** Set while standing still mounting or unmounting. */
  activity?: TrolleyActivity;
  /** Load events happen between ticks, in place. */
  event?: "attach" | "detach";
  moving: boolean;
}

/**
 * Run a plan tick by tick from `start`: what the adapter publishes, and
 * what the tests check physics against. Load events take no time.
 */
export function simulate(start: Pose, legs: Leg[], motion: Motion): Tick[] {
  const ticks: Tick[] = [];
  let { x, y, theta } = start;
  for (const leg of legs) {
    if (leg.kind === "attach" || leg.kind === "detach") {
      ticks.push({ x, y, theta, event: leg.kind, moving: false });
      continue;
    }
    if (leg.kind === "dwell") {
      for (let t = 0; t < leg.seconds - 1e-9; t += motion.step) {
        ticks.push({ x, y, theta, activity: leg.activity, moving: false });
      }
      continue;
    }
    if (leg.kind === "turn") {
      while (Math.abs(shortTurn(theta, leg.to)) >= 0.01) {
        const remaining = shortTurn(theta, leg.to);
        theta += Math.sign(remaining) * Math.min(Math.abs(remaining), motion.turnSpeed * motion.step);
        ticks.push({ x, y, theta, moving: false });
      }
      theta = leg.to;
      continue;
    }
    while (distance({ x, y }, leg) > 1e-9) {
      const d = distance({ x, y }, leg);
      const move = Math.min(d, motion.driveSpeed * motion.step);
      x += ((leg.x - x) / d) * move;
      y += ((leg.y - y) / d) * move;
      ticks.push({ x, y, theta, moving: true });
    }
  }
  return ticks;
}
