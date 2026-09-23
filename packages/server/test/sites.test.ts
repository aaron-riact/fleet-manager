import { describe, expect, test } from "bun:test";
import { Aedes } from "aedes";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgvController, VirtualAgvAdapter } from "vda-5050-lib";
import { createVerifier, serializeUsersFile } from "@fleet-manager/core";
import { attachMemoryTransport } from "@fleet-manager/vda";
import { loadSites } from "../src/sites.js";
import { buildSiteContexts, serve } from "../src/serve.js";

const site = { name: "s1", nodes: [{ id: "a", x: 0, y: 0 }], links: [] };

describe("loadSites", () => {
  test("loads *.json sites keyed by name", () => {
    const dir = mkdtempSync(join(tmpdir(), "fleet-sites-"));
    writeFileSync(join(dir, "b.json"), JSON.stringify({ ...site, name: "s2" }));
    writeFileSync(join(dir, "a.json"), JSON.stringify(site));
    writeFileSync(join(dir, "notes.txt"), "ignored");
    const sites = loadSites(dir);
    expect([...sites.keys()]).toEqual(["s1", "s2"]);
  });

  test("rejects duplicates, invalid files, missing dir", () => {
    const dir = mkdtempSync(join(tmpdir(), "fleet-sites-"));
    writeFileSync(join(dir, "a.json"), JSON.stringify(site));
    writeFileSync(join(dir, "b.json"), JSON.stringify(site));
    expect(() => loadSites(dir)).toThrow(/duplicate site/);
    const bad = mkdtempSync(join(tmpdir(), "fleet-sites-"));
    writeFileSync(join(bad, "x.json"), "{nope");
    expect(() => loadSites(bad)).toThrow(/not valid JSON/);
    expect(() => loadSites(join(tmpdir(), "fleet-no-such-dir"))).toThrow(/cannot read sites dir/);
  });

  test("serve forwards broker options to site contexts", async () => {
    const broker = await Aedes.createBroker();
    const tcp = createServer(broker.handle);
    await new Promise<void>((resolve) => tcp.listen(0, resolve));
    const address = tcp.address();
    if (address == null || typeof address === "string") throw new Error("no broker address");
    const brokerUrl = `mqtt://localhost:${address.port}`;

    const dir = mkdtempSync(join(tmpdir(), "fleet-fwd-"));
    const usersFile = join(dir, "users.json");
    const record = await createVerifier("fwd@cmr", "s3cret");
    writeFileSync(usersFile, serializeUsersFile([{ username: "fwd@cmr", sites: ["s1"], ...record }]));
    const sitesDir = join(dir, "sites");
    mkdirSync(sitesDir);
    writeFileSync(join(sitesDir, "s1.json"), JSON.stringify(site));

    // serve() drops what it is not asked to forward; this pins that it does.
    const { stop, contexts } = await serve({
      port: 0,
      usersFile,
      sitesDir,
      brokerUrl,
      interfaceName: "test-iface",
    });
    try {
      const options = contexts.get("s1")!.master.clientOptions;
      expect(options.transport.brokerUrl).toBe(brokerUrl);
      expect(options.interfaceName).toBe("test-iface");
    } finally {
      await stop();
      await new Promise<void>((resolve, reject) => {
        tcp.close((error) => (error ? reject(error) : resolve()));
      });
      broker.close();
    }
  }, 30_000);

  test("one interfaceName across several sites is refused", async () => {
    const dir = mkdtempSync(join(tmpdir(), "fleet-iface-"));
    writeFileSync(join(dir, "a.json"), JSON.stringify({ ...site, name: "a" }));
    writeFileSync(join(dir, "b.json"), JSON.stringify({ ...site, name: "b" }));
    await expect(
      buildSiteContexts(loadSites(dir), { interfaceName: "shared" }),
    ).rejects.toThrow(/one VDA topic namespace/);
  });

  test("buildSiteContexts logs each site's interface and transport", async () => {
    const dir = mkdtempSync(join(tmpdir(), "fleet-sites-"));
    writeFileSync(join(dir, "a.json"), JSON.stringify(site));
    const lines: string[] = [];
    const contexts = await buildSiteContexts(loadSites(dir), { log: (line) => void lines.push(line) });
    try {
      expect([...contexts.keys()]).toEqual(["s1"]);
      expect(lines.some((l) => l.includes("s1") && l.includes("memory bus"))).toBe(true);
    } finally {
      for (const [, ctx] of contexts) await ctx.stop();
    }
  });

  test("a site's one-way loops set its fleet limit, and a robot over it is warned about", async () => {
    // a one-way 2-cycle: one robot can use it, two can each wait on the other
    const looped = {
      name: "loopy",
      nodes: [
        { id: "x", x: 0, y: 0 },
        { id: "y", x: 10, y: 0 },
      ],
      links: [
        { source: "x", destination: "y" },
        { source: "y", destination: "x" },
      ],
    };
    const dir = mkdtempSync(join(tmpdir(), "fleet-loops-"));
    writeFileSync(join(dir, "a.json"), JSON.stringify(looped));
    const lines: string[] = [];
    const contexts = await buildSiteContexts(loadSites(dir), { log: (line) => void lines.push(line) });
    const ctx = contexts.get("loopy")!;
    const robots: AgvController[] = [];
    try {
      expect(lines).toContain("site loopy: smallest one-way loop has 2 nodes (x -> y); run at most 1 robot");
      for (const serialNumber of ["r1", "r2"]) {
        const robot = new AgvController(
          { manufacturer: "RobotCompany", serialNumber },
          {
            interfaceName: "loopy",
            vdaVersion: "2.0.0",
            transport: { brokerUrl: "mqtt://memory" },
            topicObjectValidation: { inbound: false, outbound: false },
          },
          { agvAdapterType: VirtualAgvAdapter, publishStateInterval: 250 },
          { initialPosition: { mapId: "local", x: 0, y: 0, theta: 0, lastNodeId: "0" } },
        );
        attachMemoryTransport(robot, ctx.hub);
        await robot.start();
        robots.push(robot);
      }
      const deadline = Date.now() + 10_000;
      while (!lines.some((l) => l.includes("2 robots reporting")) && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 50));
      }
      expect(lines).toContain(
        "site loopy: 2 robots reporting, more than the 1 its one-way loops allow; a full loop can deadlock",
      );
      // warned once per robot over the limit, not on every state frame
      expect(lines.filter((l) => l.includes("robots reporting"))).toHaveLength(1);
    } finally {
      for (const robot of robots) await robot.stop();
      for (const [, c] of contexts) await c.stop();
    }
  }, 30_000);
});
