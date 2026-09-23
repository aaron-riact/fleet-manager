import { describe, expect, test } from "bun:test";
import type { Site } from "@fleet-manager/core";
import { BLINK_COLOR, BLINK_MS, CARRIED_COLOR, trolleyMarkers } from "../src/trolley/markers.js";
import { TrolleyWorld } from "../src/trolley/world.js";

const site = {
  name: "markers",
  nodes: [{ id: "n", x: 0, y: 0 }],
  links: [],
  locations: [{ id: "bay", entry: "n", pickPose: { x: 0, y: 1 }, dropPose: { x: 0, y: 2 } }],
} as Site;

const dark = 0;
const lit = BLINK_MS;

describe("trolley markers", () => {
  test("a stationed trolley keeps the marker's own colour", () => {
    const world = new TrolleyWorld();
    world.seed("bay", "t1");
    const [marker] = trolleyMarkers(world, site, {}, lit);
    expect(marker).toMatchObject({ id: "trolley-t1", x: 0, y: 2 });
    expect(marker).not.toHaveProperty("color");
  });

  test("a trolley blinks at its station while a robot mounts it", () => {
    const world = new TrolleyWorld();
    world.seed("bay", "t1");
    world.setWork("r1", { activity: "mounting", station: "bay" });
    expect(trolleyMarkers(world, site, {}, lit)[0]?.color).toBe(BLINK_COLOR);
    expect(trolleyMarkers(world, site, {}, dark)[0]).not.toHaveProperty("color");
  });

  test("a carried trolley rides its robot in its own colour, and blinks while unmounting", () => {
    const world = new TrolleyWorld();
    world.seed("bay", "t1");
    world.attach("t1", "r1");
    const poses = { r1: { x: 3, y: 4, theta: 1 } };
    expect(trolleyMarkers(world, site, poses, lit)[0]).toMatchObject({ x: 3, y: 4, theta: 1, color: CARRIED_COLOR });

    world.setWork("r1", { activity: "unmounting", station: "bay" });
    expect(trolleyMarkers(world, site, poses, lit)[0]?.color).toBe(BLINK_COLOR);
    expect(trolleyMarkers(world, site, poses, dark)[0]?.color).toBe(CARRIED_COLOR);

    world.setWork("r1", undefined);
    expect(trolleyMarkers(world, site, poses, lit)[0]?.color).toBe(CARRIED_COLOR);
  });
});
