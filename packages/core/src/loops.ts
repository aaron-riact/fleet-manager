import type { Site } from "./site.js";

/**
 * Every simple loop of one-way links, each as its nodes in travel order.
 * One-way links are safe places to stop for traffic locks, except on a
 * loop: there every robot can end up waiting on the one in front. Two-way
 * links are left out; direction claims guard those. Lists every loop,
 * which is exponential in the worst case: meant for site maps, run once.
 * Pure, tested.
 */
export function oneWayLoops(site: Pick<Site, "links">): string[][] {
  const next = new Map<string, string[]>();
  for (const link of site.links) {
    if (link.bidirectional || link.source === link.destination) continue;
    next.set(link.source, [...(next.get(link.source) ?? []), link.destination]);
  }
  const order = new Map([...next.keys()].sort().map((id, i) => [id, i]));
  const loops: string[][] = [];
  // each loop is found once, from its lowest-ordered node
  for (const [start, rank] of order) {
    const walk = (at: string, path: string[]) => {
      for (const to of next.get(at) ?? []) {
        if (to === start) loops.push([...path]);
        else if ((order.get(to) ?? -1) > rank && !path.includes(to)) walk(to, [...path, to]);
      }
    };
    walk(start, [start]);
  }
  return loops;
}

/**
 * The most robots a site can run without a one-way loop filling up: its
 * smallest one-way loop, less one. A loop of N nodes with N robots on it,
 * each wanting the next node, can never move again (graferse's model
 * checker proves it on loops of 2, 3 and 4). Undefined when the site has
 * no one-way loop, so this rule sets no limit. Pure, tested.
 */
export function safeFleetSize(site: Pick<Site, "links">): { robots: number; loop: string[] } | undefined {
  const loops = oneWayLoops(site);
  if (loops.length === 0) return undefined;
  const smallest = loops.reduce((a, b) => (b.length < a.length ? b : a));
  return { robots: smallest.length - 1, loop: smallest };
}
