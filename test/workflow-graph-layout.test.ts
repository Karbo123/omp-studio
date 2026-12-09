// Geometry guards for the declared workflow graph: cards never overlap each
// other, routed edges never enter a card, labels never sit on a card/edge/other
// label, and two edges never share a collinear stretch. Runs in both directions
// because the packer swaps the main and cross axes.
import { describe, expect, it } from "vitest";
import type { WorkflowGraphEdgeView, WorkflowGraphNodeView } from "../src/shared/workflows.ts";
import { layoutWorkflowGraph, type WorkflowGraphDirection } from "../src/shared/workflow-graph-layout.ts";

type Point = { x: number; y: number };
type Rect = { x: number; y: number; width: number; height: number };
type Segment = { a: Point; b: Point };

const graph: { nodes: WorkflowGraphNodeView[]; edges: WorkflowGraphEdgeView[] } = {
  nodes: [
    { id: "start", label: "Start", kind: "work", phase: null },
    { id: "plan", label: "Plan", kind: "work", phase: null },
    { id: "left", label: "Left", kind: "work", phase: null },
    { id: "right", label: "Right", kind: "work", phase: null },
    { id: "gate", label: "Enough?", kind: "decision", phase: null },
    { id: "retry", label: "Retry", kind: "work", phase: null },
    { id: "finish", label: "Finish", kind: "work", phase: null },
    { id: "solo", label: "Solo", kind: "work", phase: null },
  ],
  edges: [
    { id: "start->plan", from: "start", to: "plan", label: null, kind: "flow" },
    { id: "plan->left", from: "plan", to: "left", label: null, kind: "flow" },
    { id: "plan->right", from: "plan", to: "right", label: null, kind: "flow" },
    { id: "left->gate", from: "left", to: "gate", label: null, kind: "flow" },
    { id: "right->gate", from: "right", to: "gate", label: null, kind: "flow" },
    { id: "gate->retry", from: "gate", to: "retry", label: "true", kind: "flow" },
    { id: "gate->finish", from: "gate", to: "finish", label: "false", kind: "flow" },
    { id: "retry->plan", from: "retry", to: "plan", label: "again", kind: "loop" },
    { id: "gate->gate", from: "gate", to: "gate", label: "retry", kind: "loop" },
    { id: "solo->solo", from: "solo", to: "solo", label: "again", kind: "loop" },
  ],
};

/** M/L/Q path → polyline; the quadratic control point is treated as a vertex (conservative). */
function pathPoints(path: string): Point[] {
  const tokens = path.match(/[MLQ]|-?\d+(?:\.\d+)?/g) ?? [];
  const points: Point[] = [];
  for (let index = 0; index < tokens.length;) {
    const command = tokens[index++];
    if (command === "M" || command === "L") {
      points.push({ x: Number(tokens[index++]), y: Number(tokens[index++]) });
    } else if (command === "Q") {
      const cx = Number(tokens[index++]);
      const cy = Number(tokens[index++]);
      points.push({ x: cx, y: cy });
      points.push({ x: Number(tokens[index++]), y: Number(tokens[index++]) });
    }
  }
  return points;
}

function segments(points: readonly Point[]): Segment[] {
  const out: Segment[] = [];
  for (let index = 1; index < points.length; index += 1) {
    const a = points[index - 1]!;
    const b = points[index]!;
    if (a.x === b.x && a.y === b.y) continue;
    out.push({ a, b });
  }
  return out;
}

function overlap(a: Rect, b: Rect, pad = 0): boolean {
  return (
    a.x < b.x + b.width + pad && a.x + a.width + pad > b.x && a.y < b.y + b.height + pad && a.y + a.height + pad > b.y
  );
}

/** Axis-aligned segment vs. the interior of a rect; touching an edge is allowed. */
function hits(segment: Segment, rect: Rect): boolean {
  const minX = Math.min(segment.a.x, segment.b.x);
  const maxX = Math.max(segment.a.x, segment.b.x);
  const minY = Math.min(segment.a.y, segment.b.y);
  const maxY = Math.max(segment.a.y, segment.b.y);
  return maxX > rect.x && minX < rect.x + rect.width && maxY > rect.y && minY < rect.y + rect.height;
}

describe.each(["vertical", "horizontal"] as WorkflowGraphDirection[])("workflow graph %s", (direction) => {
  const layout = layoutWorkflowGraph(graph, direction, "Loop");
  const rects = [...layout.positions.entries()];

  it("keeps every card apart and inside the bounds", () => {
    expect(rects).toHaveLength(graph.nodes.length);
    for (const [id, rect] of rects) {
      expect(rect.width, id).toBeGreaterThan(0);
      expect(rect.height, id).toBeGreaterThan(0);
      expect(rect.x).toBeGreaterThanOrEqual(layout.bounds.x);
      expect(rect.y).toBeGreaterThanOrEqual(layout.bounds.y);
      expect(rect.x + rect.width).toBeLessThanOrEqual(layout.bounds.x + layout.bounds.width);
      expect(rect.y + rect.height).toBeLessThanOrEqual(layout.bounds.y + layout.bounds.height);
    }
    for (let a = 0; a < rects.length; a += 1) {
      for (let b = a + 1; b < rects.length; b += 1) {
        expect(overlap(rects[a]![1], rects[b]![1]), `${rects[a]![0]} vs ${rects[b]![0]}`).toBe(false);
      }
    }
  });

  it("routes every edge without entering a card", () => {
    expect(layout.edges.size).toBe(graph.edges.length);
    for (const edge of graph.edges) {
      const route = layout.edges.get(edge.id);
      expect(route, edge.id).toBeDefined();
      const routeSegments = segments(pathPoints(route!.path));
      expect(routeSegments.length, edge.id).toBeGreaterThan(0);
      for (const segment of routeSegments) {
        for (const [id, rect] of rects) {
          expect(hits(segment, rect), `${edge.id} enters ${id}`).toBe(false);
        }
      }
    }
  });

  it("keeps labels off cards, edges and each other", () => {
    const allSegments = [...layout.edges.values()].flatMap((route) => segments(pathPoints(route.path)));
    const labels = [...layout.edges.values()]
      .map((route) => route.label)
      .filter((label): label is NonNullable<typeof label> => label !== null);
    for (const label of labels) {
      for (const [id, rect] of rects) {
        expect(overlap(label, rect), `${label.text} over ${id}`).toBe(false);
      }
      for (const segment of allSegments) {
        expect(hits(segment, label), `${label.text} over an edge`).toBe(false);
      }
      for (const other of labels) {
        if (other === label) continue;
        expect(overlap(label, other), `${label.text} over ${other.text}`).toBe(false);
      }
    }
  });

  it("never lets two edges share a collinear stretch", () => {
    const routes = [...layout.edges.entries()];
    for (let a = 0; a < routes.length; a += 1) {
      for (let b = a + 1; b < routes.length; b += 1) {
        for (const first of segments(pathPoints(routes[a]![1].path))) {
          for (const second of segments(pathPoints(routes[b]![1].path))) {
            const firstVertical = first.a.x === first.b.x;
            const secondVertical = second.a.x === second.b.x;
            if (firstVertical !== secondVertical) continue;
            if (firstVertical) {
              if (first.a.x !== second.a.x) continue;
              const from = Math.max(Math.min(first.a.y, first.b.y), Math.min(second.a.y, second.b.y));
              const to = Math.min(Math.max(first.a.y, first.b.y), Math.max(second.a.y, second.b.y));
              expect(to - from, `${routes[a]![0]} overlaps ${routes[b]![0]}`).toBeLessThanOrEqual(0.5);
            } else {
              if (first.a.y !== second.a.y) continue;
              const from = Math.max(Math.min(first.a.x, first.b.x), Math.min(second.a.x, second.b.x));
              const to = Math.min(Math.max(first.a.x, first.b.x), Math.max(second.a.x, second.b.x));
              expect(to - from, `${routes[a]![0]} overlaps ${routes[b]![0]}`).toBeLessThanOrEqual(0.5);
            }
          }
        }
      }
    }
  });
});

describe("workflow graph layout edges", () => {
  it("returns an empty layout for an empty graph", () => {
    const layout = layoutWorkflowGraph({ nodes: [], edges: [] }, "vertical", "Loop");
    expect(layout.positions.size).toBe(0);
    expect(layout.edges.size).toBe(0);
    expect(layout.bounds).toEqual({ x: 0, y: 0, width: 0, height: 0 });
  });

  it("drops dangling edges instead of routing them", () => {
    const layout = layoutWorkflowGraph(
      {
        nodes: [{ id: "a", label: "A", kind: "work", phase: null }],
        edges: [{ id: "a->b", from: "a", to: "b", label: null, kind: "flow" }],
      },
      "vertical",
      "Loop",
    );
    expect(layout.edges.size).toBe(0);
  });
});
