import { describe, expect, test } from "bun:test";
import { Auth } from "../src/auth.js";
import { buildApp } from "../src/serve.js";
import type { SiteContext } from "../src/serve.js";
import { testLogin, testSrp, testUser } from "./helpers.js";

/** Just enough of a site for the orders route, with a robot in a given state. */
function siteWith(state: { busy: boolean; parking: boolean }) {
  const dispatched: string[] = [];
  const ctx = {
    site: { name: "coalescent", nodes: [], links: [] },
    poses: new Map(),
    fleet: {
      canTakeWork: () => !state.busy || state.parking,
      isParking: () => state.parking,
      dispatch: async (agv: { serialNumber: string }) => {
        dispatched.push(agv.serialNumber);
        return "order-1";
      },
    },
  } as unknown as SiteContext;
  return { ctx, dispatched };
}

async function setup(state: { busy: boolean; parking: boolean }) {
  const auth = new Auth([await testUser("ops@cmr", "s3cret", ["coalescent"])], { srp: testSrp });
  const { ctx, dispatched } = siteWith(state);
  const app = buildApp(auth, new Map([["coalescent", ctx]]));
  const post = (path: string, body: unknown, token?: string) =>
    app.handle(
      new Request(`http://localhost${path}`, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
        body: JSON.stringify(body),
      }),
    );
  const token = await testLogin(post, "ops@cmr", "s3cret");
  const order = { serialNumber: "serena-1", waypoints: [{ nodeId: "a", x: 0, y: 0 }] };
  return { send: () => post("/api/sites/coalescent/orders", order, token), dispatched };
}

describe("orders", () => {
  test("a tour for a parking robot is accepted, and says it replaced the park", async () => {
    // Parking is not work: the fleet cancels the park and drives the tour.
    const { send, dispatched } = await setup({ busy: true, parking: true });
    const res = await send();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, replacedParking: true });
    expect(dispatched).toEqual(["serena-1"]);
  });

  test("a tour for an idle robot replaces nothing", async () => {
    const { send } = await setup({ busy: false, parking: false });
    expect(await (await send()).json()).toEqual({ ok: true, replacedParking: false });
  });

  test("a robot on real work is still refused", async () => {
    const { send, dispatched } = await setup({ busy: true, parking: false });
    expect((await send()).status).toBe(409);
    expect(dispatched).toEqual([]);
  });
});
