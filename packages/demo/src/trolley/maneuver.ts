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
  /** Follow sampled points, facing along the curve. */
  | { kind: "curve"; points: Point[] }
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

/**
 * How a robot gets onto the heading a slot needs. A capability of the
 * vehicle, not of the action: the action only says where to be, facing
 * which way.
 *
 *   pivot  turn on the spot, drive straight, turn on the spot again
 *   curve  one smooth curve from its heading to the slot's, facing along
 *          it; falls back to pivot when the curve would turn too tight
 */
export type MotionStyle = "pivot" | "curve";

/** Tightest turn a curve may make, in metres of radius. */
export const MIN_TURN_RADIUS_M = 0.35;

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

/** A long-axis angle in [0, π): a trolley is the same both ways round. */
export function axisAngle(theta: number): number {
  const a = theta % Math.PI;
  return a < 0 ? a + Math.PI : a;
}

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

/**
 * A cubic Bézier from `start`, leaving along its heading, to `end`,
 * arriving on `arrive`, as points about 0.1 m apart. Undefined when it would
 * turn tighter than the minimum radius, or the start faces away from the
 * end: then only turning on the spot gets there.
 */
export function approachCurve(start: Pose, end: Point, arrive: number): Point[] | undefined {
  const chord = distance(start, end);
  if (chord < 1e-6) return undefined;
  if (angleBetween(start.theta, bearing(start, end)) > Math.PI / 2) return undefined;
  const reach = chord * 0.45;
  const p0 = { x: start.x, y: start.y };
  const p1 = along(p0, start.theta, reach);
  const p2 = along(end, arrive + Math.PI, reach);
  const p3 = end;
  const at = (t: number) => {
    const u = 1 - t;
    return {
      x: u * u * u * p0.x + 3 * u * u * t * p1.x + 3 * u * t * t * p2.x + t * t * t * p3.x,
      y: u * u * u * p0.y + 3 * u * u * t * p1.y + 3 * u * t * t * p2.y + t * t * t * p3.y,
    };
  };
  const d1 = (t: number) => {
    const u = 1 - t;
    return {
      x: 3 * u * u * (p1.x - p0.x) + 6 * u * t * (p2.x - p1.x) + 3 * t * t * (p3.x - p2.x),
      y: 3 * u * u * (p1.y - p0.y) + 6 * u * t * (p2.y - p1.y) + 3 * t * t * (p3.y - p2.y),
    };
  };
  const d2 = (t: number) => ({
    x: 6 * (1 - t) * (p2.x - 2 * p1.x + p0.x) + 6 * t * (p3.x - 2 * p2.x + p1.x),
    y: 6 * (1 - t) * (p2.y - 2 * p1.y + p0.y) + 6 * t * (p3.y - 2 * p2.y + p1.y),
  });
  const samples = Math.max(8, Math.ceil(chord / 0.1) * 2);
  const points: Point[] = [];
  for (let i = 1; i <= samples; i++) {
    const t = i / samples;
    const v = d1(t);
    const a = d2(t);
    const speed = Math.hypot(v.x, v.y);
    if (speed < 1e-9) return undefined;
    const curvature = Math.abs(v.x * a.y - v.y * a.x) / speed ** 3;
    if (curvature > 1 / MIN_TURN_RADIUS_M) return undefined;
    points.push(at(t));
  }
  return points;
}

/**
 * Get to `end` facing `arrive`: pivot turns and straight drives via
 * `via`, or one curve, as the robot's style allows.
 */
function approach(legs: Leg[], start: Pose, via: Point, end: Point, arrive: number, style: MotionStyle): void {
  const curve = style === "curve" ? approachCurve(start, end, arrive) : undefined;
  if (curve) {
    legs.push({ kind: "curve", points: curve });
    return;
  }
  driveTo(legs, start, via);
  driveTo(legs, via, end);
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
  style?: MotionStyle;
}

export function pickPlan({ start, stance, slot, axis, onward, style = "pivot" }: PickInput): Leg[] {
  const legs: Leg[] = [];
  // facing the long side, under the trolley: via the stance, or curving in
  approach(legs, start, stance, slot, bearing(stance, slot), style);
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
  style?: MotionStyle;
}

export function dropPlan({ start, slot, axis, exit, exitDistance, style = "pivot" }: DropInput): Leg[] {
  const legs: Leg[] = [];
  // onto the long axis from the robot's own side of the slot: via a point
  // on it, or curving in
  const side = axisEndToward(axis, distance(start, slot) < 1e-6 ? start.theta : bearing(slot, start));
  const lineUp = along(slot, side, AXIS_CLEARANCE_M);
  approach(legs, start, lineUp, slot, side + Math.PI, style);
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
    if (leg.kind === "curve") {
      // along the points at driving speed, facing each stretch
      let budget = 0;
      for (const point of leg.points) {
        let d = distance({ x, y }, point);
        while (d > 1e-9) {
          const room = motion.driveSpeed * motion.step - budget;
          const move = Math.min(d, room);
          theta = bearing({ x, y }, point);
          x += ((point.x - x) / d) * move;
          y += ((point.y - y) / d) * move;
          d -= move;
          budget += move;
          if (budget >= motion.driveSpeed * motion.step - 1e-9) {
            ticks.push({ x, y, theta, moving: true });
            budget = 0;
          }
        }
      }
      if (budget > 0) ticks.push({ x, y, theta, moving: true });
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
