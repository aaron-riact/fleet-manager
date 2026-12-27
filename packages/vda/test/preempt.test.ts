import { describe, expect, test } from "bun:test";
import { ActionStatus } from "vda-5050-lib";
import type { AgvId, MasterController } from "vda-5050-lib";
import { buildLocks } from "@fleet-manager/core";
import { Fleet } from "../src/fleet.js";

const site = {
  name: "line",
  nodes: [
    { id: "a", x: 0, y: 0 },
    { id: "b", x: 10, y: 0 },
  ],
  links: [{ source: "a", destination: "b", bidirectional: true }],
};

interface OrderCallbacks {
  onOrderProcessed: (error: unknown, cancelled: boolean, active: boolean) => void;
}

/** A master that captures callbacks, so a test replays the lib's events in order. */
function heldMaster() {
  const held = {
    orders: [] as Array<{ orderId: string; cb: OrderCallbacks }>,
    cancels: [] as Array<{ onActionStateChanged: (s: { actionStatus: ActionStatus }, error: unknown) => void }>,
    master: undefined as unknown as MasterController,
  };
  held.master = {
    assignOrder: async (_agv: unknown, order: { orderId: string; orderUpdateId: number }, cb: OrderCallbacks) => {
      if (order.orderUpdateId === 0) held.orders.push({ orderId: order.orderId, cb });
    },
    initiateInstantActions: async (_agv: unknown, _actions: unknown, cb: (typeof held.cancels)[number]) => {
      held.cancels.push(cb);
    },
    createUuid: () => "u",
  } as unknown as MasterController;
  return held;
}

const settle = () => new Promise((r) => setTimeout(r, 0));
const r: AgvId = { manufacturer: "Test", serialNumber: "p-1" };
const spot = { id: "p1", x: 5, y: 5 };
const tour = [
  { nodeId: "a", x: 0, y: 0 },
  { nodeId: "b", x: 10, y: 0 },
];

describe("parking gives way to work", () => {
  test("a tour replaces a park tour: cancelled first, then sent from where the robot stopped", async () => {
    // Auto-park drives a locked tour to the spot. Parking is not work, so
    // a tour for that robot must not be refused as busy.
    const held = heldMaster();
    const fleet = new Fleet(held.master, buildLocks(site));
    const parkRide = fleet.dispatch(r, tour, { park: spot });
    parkRide.catch(() => {});
    await settle();
    expect(fleet.isParking("p-1")).toBe(true);
    expect(fleet.canTakeWork("p-1")).toBe(true);

    const work = fleet.dispatch(r, [{ nodeId: "a", x: 0, y: 0 }]);
    work.catch(() => {});
    // taken at once: not parking any more, and busy for anyone else
    expect(fleet.isParking("p-1")).toBe(false);
    expect(fleet.isBusy("p-1")).toBe(true);
    expect(fleet.canTakeWork("p-1")).toBe(false);
    await settle();
    expect(held.cancels).toHaveLength(1);
    expect(held.orders).toHaveLength(1);

    // the AGV reports the order cancelled, then the cancel action finished
    held.orders[0]!.cb.onOrderProcessed(undefined, true, false);
    held.cancels[0]!.onActionStateChanged({ actionStatus: ActionStatus.Finished }, undefined);
    await expect(parkRide).rejects.toThrow(/cancelled/);
    await settle();
    expect(held.orders).toHaveLength(2);
    expect(fleet.isParking("p-1")).toBe(false);
    expect(fleet.isBusy("p-1")).toBe(true);
    expect(fleet.orderHistory()[0]).toMatchObject({ orderId: held.orders[0]!.orderId, outcome: "cancelled" });
  });

  test("a tour replaces a free-drive park the same way", async () => {
    const held = heldMaster();
    const fleet = new Fleet(held.master, buildLocks(site));
    const park = fleet.park(r, spot);
    await settle();
    expect(fleet.isParking("p-1")).toBe(true);

    const work = fleet.dispatch(r, [{ nodeId: "a", x: 0, y: 0 }]);
    work.catch(() => {});
    await settle();
    expect(held.cancels).toHaveLength(1);
    held.orders[0]!.cb.onOrderProcessed(undefined, true, false);
    held.cancels[0]!.onActionStateChanged({ actionStatus: ActionStatus.Finished }, undefined);
    await park;
    await settle();
    expect(held.orders).toHaveLength(2);
    expect(fleet.isBusy("p-1")).toBe(true);
  });

  test("real work is still refused", async () => {
    const held = heldMaster();
    const fleet = new Fleet(held.master, buildLocks(site));
    fleet.dispatch(r, tour).catch(() => {});
    await settle();
    expect(fleet.isParking("p-1")).toBe(false);
    await expect(fleet.dispatch(r, tour)).rejects.toThrow(/busy with order/);
    expect(held.cancels).toHaveLength(0);
  });

  test("a second caller is refused while the park is being replaced", async () => {
    const held = heldMaster();
    const fleet = new Fleet(held.master, buildLocks(site));
    fleet.dispatch(r, tour, { park: spot }).catch(() => {});
    await settle();
    fleet.dispatch(r, [{ nodeId: "a", x: 0, y: 0 }]).catch(() => {});
    await expect(fleet.dispatch(r, tour)).rejects.toThrow(/busy with new work/);
    expect(held.cancels).toHaveLength(1);
  });
});
