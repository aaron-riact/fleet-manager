import { ActionStatus, VirtualAgvAdapter } from "vda-5050-lib";
import type {
  ActionContext,
  ActionStatusChangeInfo,
  AgvAdapterDebugger,
  AgvController,
  Load,
  VirtualActionDefinition,
  VirtualAgvAdapterOptions,
} from "vda-5050-lib";
import { TrolleyWorld } from "./world.js";
import { dropPlan, pickPlan, simulate } from "./maneuver.js";
import type { MotionStyle, Point, Tick } from "./maneuver.js";

export const PICK_TROLLEY = "pickTrolley";
export const DROP_TROLLEY = "dropTrolley";

/** Shared maneuver speeds so attachments can estimate action durations. */
export const TROLLEY_DRIVE_MPS = 1;
export const TROLLEY_TURN_RPS = Math.PI / 2;
/** Slack between the motion plan and the action's Running duration. */
export const TROLLEY_DURATION_MARGIN_S = 4;
/** Seconds per maneuver tick. */
const MANEUVER_STEP_S = 0.2;
/** The virtual adapter's Initializing phase, before Running starts. */
const INITIALIZING_S = 1;
/** Wrap any angle into (-π, π] so turn targets stay canonical. */
export function normAngle(theta: number): number {
  let a = theta % (2 * Math.PI);
  if (a > Math.PI) a -= 2 * Math.PI;
  if (a <= -Math.PI) a += 2 * Math.PI;
  return a;
}
/**
 * The trolley waits this far ahead of the station stance pose, along its
 * facing. Station poses are where the robot stands; the load is at the
 * spot it faces from there.
 */
export const TROLLEY_AHEAD_M = 1;

export interface TrolleyAdapterOptions extends VirtualAgvAdapterOptions {
  /**
   * Shared world: trolley positions and who carries what. Optional so the
   * constructor stays compatible with the generic adapter slot — without
   * one the adapter gets an empty world and every pick fails cleanly.
   */
  world?: TrolleyWorld;
  /**
   * How this robot gets onto a slot's heading, asked per maneuver so it can
   * change while the robot runs. One options object serves every robot, so
   * it is keyed by serial number. Pivot when absent.
   */
  motionStyle?: (serialNumber: string) => MotionStyle;
}

const num = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isFinite(value) ? value : undefined;

const str = (value: unknown): string | undefined =>
  typeof value === "string" && value.length > 0 ? value : undefined;

function params(action: ActionContext["action"]): Record<string, unknown> {
  return Object.fromEntries((action.actionParameters ?? []).map((p) => [p.key, p.value]));
}

/**
 * A trolley-aware virtual AGV. Adds pick/drop node actions to the stock
 * virtual adapter; everything else (traversal, charging, pause) is
 * inherited untouched.
 *
 * Motion model: while a pick/drop action runs, a small driver advances a
 * scripted leg plan on its own interval and publishes each step, so the
 * map sees the maneuver as ordinary position reports. The plan always
 * finishes before the action's Running duration expires (the attachments
 * builder sizes it with margin); whichever ends first stops the driver.
 *
 * Load bookkeeping is our own `carried` flag — the base adapter's private
 * load state is unreachable from a subclass, and the `loads` array we
 * publish is what the UI's laden flag reads.
 */
export class TrolleyAdapter extends VirtualAgvAdapter {
  private readonly world: TrolleyWorld;
  private readonly motionStyle: (serialNumber: string) => MotionStyle;
  private carried: string | undefined;
  private readonly drivers = new Map<string, ReturnType<typeof setInterval>>();
  /** Park angle per in-flight drop, keyed by station. */
  private readonly dropThetas = new Map<string, number>();

  constructor(controller: AgvController, options: TrolleyAdapterOptions, debug: AgvAdapterDebugger) {
    super(controller, options, debug);
    this.world = options.world ?? new TrolleyWorld();
    this.motionStyle = options.motionStyle ?? (() => "pivot");
  }

  protected override get actionDefinitions(): VirtualActionDefinition[] {
    return [...super.actionDefinitions, this.pickDef(), this.dropDef()];
  }

  override executeAction(context: ActionContext): void {
    const { action, scope } = context;
    if (scope !== "node" || (action.actionType !== PICK_TROLLEY && action.actionType !== DROP_TROLLEY)) {
      super.executeAction(context);
      return;
    }
    // Plan first, so the action runs exactly as long as its motion: the
    // Running phase starts after Initializing, and a tick of slack lets the
    // last step land before Finished. A fixed estimate left the robot
    // standing still, holding the action open, long after it had moved.
    const p = params(action);
    const ticks = this.planManeuver(action.actionType, p, context.node?.nodeId);
    const running = Math.max(0, ticks.length * MANEUVER_STEP_S - INITIALIZING_S + MANEUVER_STEP_S);
    const timed: ActionContext = {
      ...context,
      action: {
        ...action,
        actionParameters: [
          ...(action.actionParameters ?? []).filter((kv) => kv.key !== "duration"),
          { key: "duration", value: running },
        ],
      },
    };
    // The base rejects failed preconditions synchronously through
    // updateActionStatus — watch for that so we only drive accepted actions.
    // The same wrapper later sees the terminal transition and stops the
    // driver even if our plan overruns its duration estimate.
    const wrapped: ActionContext = {
      ...timed,
      updateActionStatus: (change: ActionStatusChangeInfo) => {
        if (change.actionStatus === ActionStatus.Finished || change.actionStatus === ActionStatus.Failed) {
          this.stopDriver(action.actionId);
        }
        context.updateActionStatus(change);
      },
    };
    let accepted = true;
    const guard: ActionContext = {
      ...wrapped,
      updateActionStatus: (change: ActionStatusChangeInfo) => {
        if (change.actionStatus === ActionStatus.Failed) accepted = false;
        wrapped.updateActionStatus(change);
      },
    };
    super.executeAction(guard);
    if (accepted) this.startDriver(action.actionId, p, ticks);
  }

  /**
   * The next order node after the action's node, so the maneuver ends facing
   * onward instead of snapping round when traversal resumes. Reads the
   * controller's active order (nodes beyond the lock horizon are present but
   * unreleased; only their position is taken). Unknown when the action sits
   * on the last node.
   */
  private onwardPoint(nodeId: string | undefined): Point | undefined {
    if (nodeId === undefined) return undefined;
    const order = (
      this.controller as unknown as {
        currentOrder?: { nodes?: Array<{ nodeId?: string; nodePosition?: { x?: number; y?: number } }> };
      }
    ).currentOrder;
    const nodes = order?.nodes;
    if (!nodes) return undefined;
    const i = nodes.findIndex((n) => n.nodeId === nodeId);
    const next = i >= 0 ? nodes[i + 1]?.nodePosition : undefined;
    if (next?.x === undefined || next?.y === undefined) return undefined;
    return { x: next.x, y: next.y };
  }

  override cancelAction(context: ActionContext): void {
    this.stopDriver(context.action.actionId);
    super.cancelAction(context);
  }

  override detach(context: Parameters<VirtualAgvAdapter["detach"]>[0]): void {
    for (const id of [...this.drivers.keys()]) this.stopDriver(id);
    super.detach(context);
  }

  private pickDef(): VirtualActionDefinition {
    return {
      actionType: PICK_TROLLEY,
      actionScopes: "node",
      actionParameterConstraints: {
        station: (v) => str(v) !== undefined,
        stanceX: (v) => num(v) !== undefined,
        stanceY: (v) => num(v) !== undefined,
        stanceTheta: (v) => num(v) !== undefined,
        dockX: (v) => num(v) !== undefined,
        dockY: (v) => num(v) !== undefined,
        duration: (v) => v === undefined || num(v) !== undefined,
      },
      actionExecutable: (action) => {
        const p = params(action);
        if (this.carried !== undefined) return `already carrying trolley "${this.carried}"`;
        const station = str(p["station"]);
        if (station === undefined) return "missing station parameter";
        const trolley = this.world.trolleyAt(station);
        return trolley === undefined ? `no trolley at station "${station}"` : "";
      },
      transitions: {
        ON_INIT: { next: ActionStatus.Initializing },
        ON_CANCEL: {},
        [ActionStatus.Initializing]: { durationTime: 1, next: ActionStatus.Running },
        [ActionStatus.Running]: { durationTime: ["duration", 8], next: ActionStatus.Finished },
        [ActionStatus.Finished]: {
          resultDescription: () => "pickTrolley finished",
          // Resolve the trolley at finish time, not at action start: the
          // world may have changed while driving here (locked nodes make
          // this near-impossible, but the check is one line).
          linkedState: (context) => this.finishPick(str(params(context.action)["station"])),
        },
        [ActionStatus.Failed]: {
          errorDescription: () => "pickTrolley failed",
        },
      },
    };
  }

  private dropDef(): VirtualActionDefinition {
    return {
      actionType: DROP_TROLLEY,
      actionScopes: "node",
      actionParameterConstraints: {
        station: (v) => str(v) !== undefined,
        stanceX: (v) => num(v) !== undefined,
        stanceY: (v) => num(v) !== undefined,
        dockX: (v) => num(v) !== undefined,
        dockY: (v) => num(v) !== undefined,
        dockTheta: (v) => num(v) !== undefined,
        trolleyTheta: (v) => num(v) !== undefined,
        exitDist: (v) => num(v) !== undefined && (v as number) >= 0,
        duration: (v) => v === undefined || num(v) !== undefined,
      },
      actionExecutable: (action) => {
        if (this.carried === undefined) return "no load to drop";
        const p = params(action);
        const station = str(p["station"]);
        if (station === undefined) return "missing station parameter";
        const occupant = this.world.trolleyAt(station);
        return occupant !== undefined && occupant !== this.carried
          ? `station "${station}" already holds trolley "${occupant}"`
          : "";
      },
      transitions: {
        ON_INIT: { next: ActionStatus.Initializing },
        ON_CANCEL: {},
        [ActionStatus.Initializing]: { durationTime: 1, next: ActionStatus.Running },
        [ActionStatus.Running]: { durationTime: ["duration", 12], next: ActionStatus.Finished },
        [ActionStatus.Finished]: {
          resultDescription: () => "dropTrolley finished",
          linkedState: (context) => this.finishDrop(str(params(context.action)["station"])),
        },
        [ActionStatus.Failed]: {
          errorDescription: () => "dropTrolley failed",
        },
      },
    };
  }

  private trolleyLoad(trolleyId: string): Load {
    return {
      loadId: trolleyId,
      loadType: "Trolley",
      loadDimensions: { length: 1, width: 0.8, height: 1.2 },
      weight: 50,
    };
  }

  /** Attach mid-maneuver (at the slot); the finish handler retries if the plan overran. */
  private doAttach(station: string | undefined): void {
    if (station === undefined || this.carried !== undefined) return;
    const serial = this.controller.agvId.serialNumber ?? "unknown";
    const picked = this.world.trolleyAt(station);
    if (picked === undefined || this.world.carrierOf(picked) !== undefined) return;
    this.world.attach(picked, serial);
    this.carried = picked;
    this.controller.updatePartialState({ loads: [this.trolleyLoad(picked)] }, true);
  }

  /** Detach mid-maneuver (at the slot); the finish handler retries if the plan overran. */
  private doDetach(station: string | undefined, theta: number | undefined): void {
    if (station === undefined || this.carried === undefined || theta === undefined) return;
    const load = this.carried;
    try {
      this.world.place(station, load, theta);
    } catch {
      return;
    }
    this.carried = undefined;
    this.controller.updatePartialState({ loads: [] }, true);
  }

  private finishPick(station: string | undefined): { loads: Load[] } {
    const serial = this.controller.agvId.serialNumber ?? "unknown";
    if (station !== undefined && this.carried !== undefined && this.world.carrierOf(this.carried) === serial) {
      return { loads: [this.trolleyLoad(this.carried)] };
    }
    const picked = station === undefined ? undefined : this.world.trolleyAt(station);
    if (picked === undefined || this.world.carrierOf(picked) !== undefined) return { loads: [] };
    this.world.attach(picked, serial);
    this.carried = picked;
    return { loads: [this.trolleyLoad(picked)] };
  }

  private finishDrop(station: string | undefined): { loads: Load[] } {
    // Already detached mid-maneuver: nothing left to do.
    if (this.carried === undefined) return { loads: [] };
    const load = this.carried;
    this.carried = undefined;
    if (load === undefined) return { loads: [] };
    if (station !== undefined) {
      // The trolley parks perpendicular to the stance facing: its long
      // side faces the triangle. Captured at action start so the angle
      // never depends on where the motion happened to end.
      const theta = this.dropThetas.get(station) ?? 0;
      this.dropThetas.delete(station);
      try {
        this.world.place(station, load, theta);
      } catch {
        // Occupied mid-maneuver (shouldn't happen under node locks): keep
        // the load rather than lose a trolley.
        this.carried = load;
        return {
          loads: [{ loadId: load, loadType: "Trolley" }],
        };
      }
    }
    return { loads: [] };
  }

  /** The maneuver as ticks, from where the robot stands now. */
  private planManeuver(type: string, p: Record<string, unknown>, nodeId: string | undefined): Tick[] {
    const start = { ...this.vehicleState.position };
    const station = str(p["station"]);
    const stance = { x: num(p["stanceX"]) ?? start.x, y: num(p["stanceY"]) ?? start.y };
    const slot = { x: num(p["dockX"]) ?? start.x, y: num(p["dockY"]) ?? start.y };
    const onward = this.onwardPoint(nodeId);
    const style = this.motionStyle(this.controller.agvId.serialNumber ?? "unknown");
    const legs =
      type === PICK_TROLLEY
        ? pickPlan({
            start,
            stance,
            slot,
            axis: this.world.trolleyPose(station ?? "")?.theta ?? (num(p["stanceTheta"]) ?? 0) + Math.PI / 2,
            onward,
            style,
          })
        : dropPlan({
            start,
            slot,
            axis: num(p["dockTheta"]) ?? 0,
            exit: stance,
            exitDistance: num(p["exitDist"]) ?? 0,
            style,
          });
    return simulate(start, legs, { driveSpeed: TROLLEY_DRIVE_MPS, turnSpeed: TROLLEY_TURN_RPS, step: MANEUVER_STEP_S });
  }

  private startDriver(actionId: string, p: Record<string, unknown>, ticks: Tick[]): void {
    this.stopDriver(actionId);
    const start = { ...this.vehicleState.position };
    const station = str(p["station"]);
    const serial = this.controller.agvId.serialNumber ?? "unknown";
    const trolleyTheta = num(p["trolleyTheta"]);
    if (station !== undefined && trolleyTheta !== undefined) this.dropThetas.set(station, trolleyTheta);
    this.startDriving(0, 0, true);
    let i = 0;
    let at = { x: start.x, y: start.y };
    const timer = setInterval(() => {
      const tick = ticks[i];
      if (!tick) {
        this.stopDriver(actionId);
        return;
      }
      i += 1;
      // standing still to lift or lower: the map shows it
      if (station !== undefined) {
        this.world.setWork(serial, tick.activity === undefined ? undefined : { activity: tick.activity, station });
      }
      // Load events happen in place, at the slot, after the robot has
      // stood still mounting or unmounting.
      if (tick.event === "attach") {
        this.doAttach(station);
        return;
      }
      if (tick.event === "detach") {
        // parked on its long axis; a trolley is the same both ways round
        this.doDetach(station, ((tick.theta % Math.PI) + Math.PI) % Math.PI);
        return;
      }
      if (tick.moving) this.updateBatteryState(tick.x - at.x, tick.y - at.y);
      at = { x: tick.x, y: tick.y };
      const speed = tick.moving ? TROLLEY_DRIVE_MPS : 0;
      this.publish(tick.x, tick.y, tick.theta, Math.cos(tick.theta) * speed, Math.sin(tick.theta) * speed);
    }, MANEUVER_STEP_S * 1000);
    this.drivers.set(actionId, timer);
  }

  private publish(x: number, y: number, theta: number, vx: number, vy: number): void {
    this.controller.updateAgvPositionVelocity(
      { mapId: "local", x, y, theta, positionInitialized: true },
      { vx, vy },
      true,
    );
    // Mirror into the adapter's own position. The controller state above
    // is what the map shows, but traversal resumes from the adapter's
    // internal pose — without this the next edge starts at the stale
    // arrival node and the robot visibly teleports back to it.
    const internal = this.vehicleState as unknown as { position: { x: number; y: number; theta: number } };
    internal.position.x = x;
    internal.position.y = y;
    internal.position.theta = theta;
  }

  private stopDriver(actionId: string): void {
    const timer = this.drivers.get(actionId);
    if (timer === undefined) return;
    clearInterval(timer);
    this.drivers.delete(actionId);
    this.world.setWork(this.controller.agvId.serialNumber ?? "unknown", undefined);
    try {
      this.stopDriving(true);
    } catch {
      // Detach/shutdown path: the controller may already be gone.
    }
  }
}
