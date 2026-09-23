import { describe, expect, test } from "bun:test";
import type { Site } from "@fleet-manager/core";
import { manualTour } from "../src/trolley/tour.js";

const site = {
  name: "tour",
  nodes: [
    { id: "a", x: 0, y: 0 },
    { id: "b", x: 4, y: 0 },
  ],
  links: [{ source: "a", destination: "b", bidirectional: true }],
  locations: [
    { id: "from", entry: "a", pickPose: { x: 0, y: 1 }, dropPose: { x: 0, y: 2 } },
    { id: "to", entry: "b", pickPose: { x: 4, y: 1 }, dropPose: { x: 4, y: 2 } },
  ],
} as Site;

const waypoints = [
  { nodeId: "a", x: 0, y: 0 },
  { nodeId: "b", x: 4, y: 0 },
];

describe("manualTour", () => {
  test("work rides the stations' entries", () => {
    const { waypoints: out } = manualTour(site, { waypoints, pickupStationId: "from", dropStationId: "to" });
    expect(out[0]!.actions?.map((a) => a.actionType)).toEqual(["pickTrolley"]);
    expect(out[1]!.actions?.map((a) => a.actionType)).toEqual(["dropTrolley"]);
  });

  test("a tour that drops a trolley keeps no exit leg back to it", () => {
    // the exit is the drop station's pose, where the trolley now stands:
    // the drop's own maneuver already drove there and out again
    const tour = manualTour(site, {
      waypoints,
      pickupStationId: "from",
      dropStationId: "to",
      exit: { x: 4, y: 2 },
    });
    expect(tour.exit).toBeUndefined();
  });

  test("a tour without drop work keeps its exit leg", () => {
    const tour = manualTour(site, { waypoints, exit: { x: 4, y: 2 } });
    expect(tour.exit).toEqual({ x: 4, y: 2 });
    expect(tour.waypoints.every((w) => !("actions" in w))).toBe(true);
  });
});
