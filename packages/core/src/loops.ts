import type { Site } from "./site.js";

/**
 * The one-way loop with the fewest nodes, in travel order, or undefined
 * when there is none. One-way links are safe places to stop for traffic
 * locks, except on a loop: there every robot can end up waiting on the one
 * in front. Two-way links are left out; direction claims guard those.
 * Breadth-first from every node, O(V (V + E)), without listing loops.
 *
 * Stop-gap copy of graferse's shortestLoop (unreleased as of graferse
 * 0.2.0). Replace with it when fleet-manager upgrades. Pure, tested.
 */
export function shortestOneWayLoop(site: Pick<Site, "links">): string[] | undefined {
  const next = new Map<string, string[]>();
  for (const link of site.links) {
    if (link.bidirectional || link.source === link.destination) continue;
    const out = next.get(link.source) ?? [];
    if (!out.includes(link.destination)) out.push(link.destination);
    next.set(link.source, out);
  }
  let best: string[] | undefined;
  for (const start of next.keys()) {
    const parent = new Map<string, string | undefined>([[start, undefined]]);
    const queue = [start];
    search: while (queue.length > 0) {
      const at = queue.shift()!;
      for (const to of next.get(at) ?? []) {
        if (to === start) {
          const loop: string[] = [];
          for (let node: string | undefined = at; node !== undefined; node = parent.get(node)) loop.unshift(node);
          if (!best || loop.length < best.length) best = loop;
          break search;
        }
        if (!parent.has(to)) {
          parent.set(to, at);
          queue.push(to);
        }
      }
    }
  }
  return best;
}

/**
 * The most robots a site can run without a one-way loop filling up: its
 * smallest one-way loop, less one. A loop of N nodes with N robots on it,
 * each wanting the next node, can never move again. Undefined when the site
 * has no one-way loop, so this rule sets no limit. Pure, tested.
 */
export function safeFleetSize(site: Pick<Site, "links">): { robots: number; loop: string[] } | undefined {
  const loop = shortestOneWayLoop(site);
  return loop === undefined ? undefined : { robots: loop.length - 1, loop };
}
