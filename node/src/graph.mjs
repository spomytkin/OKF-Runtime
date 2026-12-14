// Graph construction and traversal.
import { PyValueError, dict, pySorted, pyStr } from "./py.mjs";

export function neighborhood(startId, forwardLinks, reverseLinks, depth = 1, via = null) {
  if (depth < 0) throw new PyValueError("depth must be >= 0");

  const visited = new Set([startId]);
  const queue = [[startId, 0]];
  const edges = [];

  while (queue.length > 0) {
    const [current, distance] = queue.shift();
    if (distance >= depth) continue;

    for (const link of forwardLinks[current] ?? []) {
      const linkVia = link.via ?? "body";
      if (via && via.length > 0 && !via.includes(linkVia)) continue;
      const target = link.resolved_id;
      if (!target) continue;
      const targetId = pyStr(target);
      const edge = dict();
      edge.source = current;
      edge.target = targetId;
      edge.direction = "forward";
      edge.via = pyStr(linkVia);
      edges.push(edge);
      if (!visited.has(targetId)) {
        visited.add(targetId);
        queue.push([targetId, distance + 1]);
      }
    }

    for (const link of reverseLinks[current] ?? []) {
      const linkVia = link.via ?? "body";
      if (via && via.length > 0 && !via.includes(linkVia)) continue;
      const sourceId = pyStr(link.source_id);
      const edge = dict();
      edge.source = sourceId;
      edge.target = current;
      edge.direction = "reverse";
      edge.via = pyStr(linkVia);
      edges.push(edge);
      if (!visited.has(sourceId)) {
        visited.add(sourceId);
        queue.push([sourceId, distance + 1]);
      }
    }
  }

  const result = dict();
  result.start = startId;
  result.depth = depth;
  result.nodes = pySorted([...visited]);
  result.edges = edges;
  return result;
}
