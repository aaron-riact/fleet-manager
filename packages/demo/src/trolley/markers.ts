import type { Site } from "@fleet-manager/core";
import { theme } from "@fleet-manager/ui";
import type { MapMarker } from "@fleet-manager/ui";
import { stationDock } from "./attachments.js";
import type { TrolleyWorld } from "./world.js";

/** Blink period while a robot mounts or unmounts, in ms per phase. */
export const BLINK_MS = 250;

/** Colour a trolley is drawn in while a robot carries it. */
export const CARRIED_COLOR = theme.ok;

/** The bright phase of the blink; the other phase is the marker's own colour. */
export const BLINK_COLOR = theme.text;

/**
 * Map markers for every trolley: stationed ones at their slot, carried ones
 * on their robot, turning with it. A trolley blinks while a robot stands
 * still lifting it (still at the station) or lowering it (still aboard), and
 * is drawn in its own colour while carried. Pure, tested: `now` drives the
 * blink, so poses arriving while the robot stands still keep it going.
 */
export function trolleyMarkers(
  world: TrolleyWorld,
  site: Site,
  poses: Record<string, { x: number; y: number; theta: number }>,
  now: number,
): MapMarker[] {
  const lit = Math.floor(now / BLINK_MS) % 2 === 1;
  const work = world.work();
  const out: MapMarker[] = [];
  for (const station of world.stations()) {
    const trolley = world.trolleyAt(station);
    const dock = stationDock(site, station);
    if (!trolley || !dock) continue;
    const mounting = work.some((w) => w.activity === "mounting" && w.station === station);
    out.push({
      id: `trolley-${trolley}`,
      x: dock.x,
      y: dock.y,
      label: trolley,
      theta: dock.theta,
      ...(mounting && lit ? { color: BLINK_COLOR } : {}),
    });
  }
  for (const { trolleyId, carrier } of world.aboard()) {
    const pose = poses[carrier];
    if (!pose || !Number.isFinite(pose.x) || !Number.isFinite(pose.y)) continue;
    const unmounting = work.some((w) => w.activity === "unmounting" && w.carrier === carrier);
    // Aboard, the trolley rides the robot: same fix, same heading, so the
    // rectangle visibly turns with it.
    out.push({
      id: `trolley-${trolleyId}`,
      x: pose.x,
      y: pose.y,
      label: trolleyId,
      color: unmounting && lit ? BLINK_COLOR : CARRIED_COLOR,
      ...(Number.isFinite(pose.theta) ? { theta: pose.theta } : {}),
    });
  }
  return out;
}
