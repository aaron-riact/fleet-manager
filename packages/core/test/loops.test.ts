import { describe, expect, test } from "bun:test";
import { oneWayLoops, safeFleetSize } from "../src/loops.js";
import { parseSite } from "../src/site.js";
import { readFileSync } from "node:fs";

const oneway = (source: string, destination: string) => ({ source, destination });

describe("oneWayLoops", () => {
  test("finds each one-way loop once, in travel order", () => {
    const loops = oneWayLoops({
      links: [
        oneway("a", "b"), oneway("b", "c"), oneway("c", "a"),
        oneway("c", "d"), oneway("d", "c"),
        oneway("d", "e"), // leads nowhere back
      ],
    });
    expect(loops).toEqual([
      ["a", "b", "c"],
      ["c", "d"],
    ]);
  });

  test("two-way links are not loops: direction claims guard them", () => {
    expect(
      oneWayLoops({
        links: [
          { source: "a", destination: "b", bidirectional: true },
          { source: "b", destination: "c", bidirectional: true },
          { source: "c", destination: "a", bidirectional: true },
        ],
      }),
    ).toEqual([]);
  });
});

describe("safeFleetSize", () => {
  test("is the smallest one-way loop less one", () => {
    const size = safeFleetSize({
      links: [
        oneway("a", "b"), oneway("b", "c"), oneway("c", "d"), oneway("d", "a"),
        oneway("x", "y"), oneway("y", "z"), oneway("z", "x"),
      ],
    });
    expect(size).toEqual({ robots: 2, loop: ["x", "y", "z"] });
  });

  test("a site without one-way loops sets no limit", () => {
    expect(safeFleetSize({ links: [oneway("a", "b")] })).toBeUndefined();
  });

  test("the coalescent seed allows three robots", () => {
    // its smallest one-way loops have four nodes
    const site = parseSite(readFileSync(new URL("../../../data/seed/sites/coalescent.json", import.meta.url), "utf8"));
    expect(safeFleetSize(site)?.robots).toBe(3);
  });
});
