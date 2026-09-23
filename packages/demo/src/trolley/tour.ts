import type { Site } from "@fleet-manager/core";
import { dropAttachments, pickAttachments, stationEntry } from "./attachments.js";

interface Waypoint {
  nodeId: string;
  x: number;
  y: number;
}

export interface ManualTourInput {
  waypoints: Waypoint[];
  pickupStationId?: string;
  dropStationId?: string;
  /** Where the composer wants the tour to end, off the graph. */
  exit?: { x: number; y: number };
}

/**
 * A manual tour's waypoints with the trolley work attached, and whether it
 * keeps the composer's exit leg. Work rides the waypoints at the stations'
 * entries, not the tour ends, which start at the node nearest the robot:
 * the first visit for the pick, the last for the drop.
 *
 * A tour that drops a trolley ends with the drop's own maneuver, which
 * drives to the station and out again. The composer's exit leg, to the
 * station's pose, would send the robot back to the trolley it just left,
 * so it is dropped. Pure, tested.
 */
export function manualTour(site: Site, input: ManualTourInput) {
  const pickEntry = input.pickupStationId ? stationEntry(site, input.pickupStationId) : undefined;
  const dropEntry = input.dropStationId ? stationEntry(site, input.dropStationId) : undefined;
  const pickAt = pickEntry === undefined ? -1 : input.waypoints.findIndex((w) => w.nodeId === pickEntry);
  const dropAt = dropEntry === undefined ? -1 : input.waypoints.map((w) => w.nodeId).lastIndexOf(dropEntry);
  let drops = false;
  const waypoints = input.waypoints.map((w, i) => {
    const pick = i === pickAt && input.pickupStationId ? pickAttachments(site, input.pickupStationId) : [];
    const drop = i === dropAt && input.dropStationId ? dropAttachments(site, input.dropStationId) : [];
    if (drop.length > 0) drops = true;
    const actions = [...pick, ...drop];
    return actions.length > 0 ? { nodeId: w.nodeId, x: w.x, y: w.y, actions } : { nodeId: w.nodeId, x: w.x, y: w.y };
  });
  return { waypoints, exit: drops ? undefined : input.exit };
}
