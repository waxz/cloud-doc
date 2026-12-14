import { ActionIcon, Badge, Button, Checkbox, CloseButton, Group, Loader, Stack, Text, Tooltip } from '@mantine/core';
import { IconMinus, IconPlus, IconZoomReset } from '@tabler/icons-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { api, type GraphEdge, type GraphNode, type WorkspaceGraph } from './api';
import { errorText } from './util';

interface Props {
  wid: string;
  onOpenPage: (pageId: string, threadId?: string) => void;
}

interface Point {
  x: number;
  y: number;
}

const nodeFilters: { kind: GraphNode['kind']; label: string }[] = [
  { kind: 'article', label: 'Articles' },
  { kind: 'comment', label: 'Passage notes' },
  { kind: 'discussion', label: 'Discussions' },
  { kind: 'keyword', label: 'Keywords' },
];

const edgeFilters: { kind: GraphEdge['kind']; label: string }[] = [
  { kind: 'references', label: 'References' },
  { kind: 'annotates', label: 'Annotations' },
  { kind: 'tagged', label: 'Shared keywords' },
];

function toggleFilter<T extends string>(current: T[], value: T, checked: boolean): T[] {
  if (current.includes(value) === checked) return current;
  return checked ? [...current, value] : current.filter((item) => item !== value);
}

function graphPositions(graph: WorkspaceGraph): Map<string, Point> {
  const positions = new Map<string, Point>();
  const nodeById = new Map(graph.nodes.map((node) => [node.id, node]));
  const articles = graph.nodes.filter((node) => node.kind === 'article');
  const center = { x: 500, y: 360 };
  articles.forEach((node, index) => {
    const angle = -Math.PI / 2 + (Math.PI * 2 * index) / Math.max(articles.length, 1);
    const radius = articles.length < 2 ? 0 : Math.min(235, 100 + articles.length * 4);
    positions.set(node.id, { x: center.x + Math.cos(angle) * radius, y: center.y + Math.sin(angle) * radius });
  });

  const annotations = new Map<string, GraphNode[]>();
  const tagOwners = new Map<string, string[]>();
  for (const edge of graph.edges) {
    if (edge.kind === 'annotates') {
      const node = nodeById.get(edge.target);
      if (node) annotations.set(edge.source, [...(annotations.get(edge.source) ?? []), node]);
    } else if (edge.kind === 'tagged') {
      tagOwners.set(edge.target, [...(tagOwners.get(edge.target) ?? []), edge.source]);
    }
  }
  for (const [pageId, nodes] of annotations) {
    const parent = positions.get(pageId) ?? center;
    nodes.forEach((node, index) => {
      const angle = -Math.PI / 2 + (Math.PI * 2 * index) / Math.max(nodes.length, 1);
      const radius = nodes.length > 8 ? 112 : 84;
      positions.set(node.id, { x: parent.x + Math.cos(angle) * radius, y: parent.y + Math.sin(angle) * radius });
    });
  }

  const keywords = graph.nodes.filter((node) => node.kind === 'keyword');
  keywords.forEach((node, index) => {
    const owners = tagOwners.get(node.id) ?? [];
    const coords = owners.map((id) => positions.get(id)).filter((p): p is Point => !!p);
    if (coords.length === 1) {
      const owner = coords[0]!;
      const angle = Math.atan2(owner.y - center.y, owner.x - center.x) + ((index % 5) - 2) * 0.35;
      positions.set(node.id, { x: owner.x + Math.cos(angle) * 78, y: owner.y + Math.sin(angle) * 78 });
    } else {
      const angle = -Math.PI / 2 + (Math.PI * 2 * index) / Math.max(keywords.length, 1);
      positions.set(node.id, { x: center.x + Math.cos(angle) * 320, y: center.y + Math.sin(angle) * 280 });
    }
  });
  return positions;
}

function nodeColor(kind: GraphNode['kind']): string {
  if (kind === 'article') return '#4c6ef5';
  if (kind === 'comment') return '#e67700';
  if (kind === 'discussion') return '#12b886';
  return '#868e96';
}

export function GraphPanel({ wid, onOpenPage }: Props) {
  const [graph, setGraph] = useState<WorkspaceGraph | null>(null);
  const [error, setError] = useState('');
  const [shownNodes, setShownNodes] = useState<GraphNode['kind'][]>(nodeFilters.map((filter) => filter.kind));
  const [shownEdges, setShownEdges] = useState<GraphEdge['kind'][]>(edgeFilters.map((filter) => filter.kind));
  const [selectedKeyword, setSelectedKeyword] = useState<string | null>(null);
  const [scale, setScale] = useState(1);
  const [offset, setOffset] = useState({ x: 0, y: 0 });
  const svg = useRef<SVGSVGElement>(null);
  const drag = useRef<{ x: number; y: number; offsetX: number; offsetY: number } | null>(null);
  const pinch = useRef<{ distance: number; scale: number } | null>(null);

  useEffect(() => {
    let active = true;
    setGraph(null);
    setSelectedKeyword(null);
    setError('');
    api.graph(wid).then(
      (data) => { if (active) setGraph(data); },
      (cause) => { if (active) setError(errorText(cause)); },
    );
    return () => { active = false; };
  }, [wid]);

  useEffect(() => {
    const el = svg.current;
    if (!el) return;
    const onWheel = (event: WheelEvent) => {
      event.preventDefault();
      setScale((value) => Math.min(2.5, Math.max(0.45, value + (event.deltaY < 0 ? 0.08 : -0.08))));
    };
    const touchDist = (touches: TouchList) => {
      if (touches.length < 2) return 0;
      const dx = touches[0]!.clientX - touches[1]!.clientX;
      const dy = touches[0]!.clientY - touches[1]!.clientY;
      return Math.hypot(dx, dy);
    };
    const onTouchStart = (event: TouchEvent) => {
      if (event.touches.length === 2) {
        drag.current = null;
        pinch.current = { distance: touchDist(event.touches), scale };
      }
    };
    const onTouchMove = (event: TouchEvent) => {
      if (event.touches.length === 2 && pinch.current && pinch.current.distance > 0) {
        event.preventDefault();
        const ratio = touchDist(event.touches) / pinch.current.distance;
        setScale(Math.min(2.5, Math.max(0.45, pinch.current.scale * ratio)));
      }
    };
    const onTouchEnd = () => {
      if (pinch.current) pinch.current = null;
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    el.addEventListener('touchstart', onTouchStart, { passive: true });
    el.addEventListener('touchmove', onTouchMove, { passive: false });
    el.addEventListener('touchend', onTouchEnd);
    return () => {
      el.removeEventListener('wheel', onWheel);
      el.removeEventListener('touchstart', onTouchStart);
      el.removeEventListener('touchmove', onTouchMove);
      el.removeEventListener('touchend', onTouchEnd);
    };
  }, [graph, scale]);

  const points = useMemo(() => graph ? graphPositions(graph) : new Map<string, Point>(), [graph]);
  if (error) return <Text c="red" role="alert">{error}</Text>;
  if (!graph) return <Group justify="center" p="xl"><Loader size="sm" /><Text size="sm" c="dimmed">Building workspace graph…</Text></Group>;
  if (!graph.nodes.length) return <Text c="dimmed" ta="center" p="xl">Add articles, tags, or discussions to build your workspace graph.</Text>;

  const keywordNeighbors = selectedKeyword
    ? new Set([
        selectedKeyword,
        ...graph.edges.filter((e) => e.target === selectedKeyword).map((e) => e.source),
        ...graph.edges.filter((e) => e.source === selectedKeyword).map((e) => e.target),
      ])
    : null;
  const visibleNodes = graph.nodes.filter(
    (node) => shownNodes.includes(node.kind) && (!keywordNeighbors || keywordNeighbors.has(node.id))
  );
  const visibleNodeIds = new Set(visibleNodes.map((node) => node.id));
  const visibleEdges = graph.edges.filter((edge) =>
    shownEdges.includes(edge.kind) && visibleNodeIds.has(edge.source) && visibleNodeIds.has(edge.target)
  );
  const moveStart = (event: React.PointerEvent<SVGSVGElement>) => {
    if ((event.target as Element).closest('.graph-node')) return;
    drag.current = { x: event.clientX, y: event.clientY, offsetX: offset.x, offsetY: offset.y };
    event.currentTarget.setPointerCapture(event.pointerId);
  };
  const move = (event: React.PointerEvent<SVGSVGElement>) => {
    if (!drag.current) return;
    setOffset({
      x: drag.current.offsetX + event.clientX - drag.current.x,
      y: drag.current.offsetY + event.clientY - drag.current.y,
    });
  };
  const finishMove = () => { drag.current = null; };

  return (
    <Stack gap="xs" className="graph-panel">
      <Group justify="space-between" wrap="wrap" gap="xs">
        <Group gap="xs" className="graph-legend">
          {([
            ['article', 'Article'],
            ['comment', 'Passage note'],
            ['discussion', 'Discussion'],
            ['keyword', 'Keyword'],
          ] as const).map(([kind, label]) => (
            <Text key={kind} size="xs" c="dimmed"><i className={`graph-key ${kind}`} />{label}</Text>
          ))}
        </Group>
        <Group gap={4}>
          <Tooltip label="Zoom out"><ActionIcon size="sm" variant="default" aria-label="Zoom out" onClick={() => setScale((value) => Math.max(0.5, value - 0.1))}><IconMinus size={15} /></ActionIcon></Tooltip>
          <Tooltip label="Reset view"><ActionIcon size="sm" variant="default" aria-label="Reset graph view" onClick={() => { setScale(1); setOffset({ x: 0, y: 0 }); }}><IconZoomReset size={15} /></ActionIcon></Tooltip>
          <Tooltip label="Zoom in"><ActionIcon size="sm" variant="default" aria-label="Zoom in" onClick={() => setScale((value) => Math.min(2, value + 0.1))}><IconPlus size={15} /></ActionIcon></Tooltip>
        </Group>
      </Group>
      <Group gap="xs" wrap="wrap" className="graph-filters" align="center">
        <Text size="xs" c="dimmed">Show</Text>
        <Group gap="xs" wrap="wrap" role="group" aria-label="Filter graph node types">
          {nodeFilters.map((filter) => (
            <Checkbox
              key={filter.kind}
              size="xs"
              label={filter.label}
              checked={shownNodes.includes(filter.kind)}
              onChange={(event) => {
                const checked = event.currentTarget.checked;
                setShownNodes((current) => toggleFilter(current, filter.kind, checked));
              }}
            />
          ))}
        </Group>
        <Text size="xs" c="dimmed">Links</Text>
        <Group gap="xs" wrap="wrap" role="group" aria-label="Filter graph link types">
          {edgeFilters.map((filter) => (
            <Checkbox
              key={filter.kind}
              size="xs"
              label={filter.label}
              checked={shownEdges.includes(filter.kind)}
              onChange={(event) => {
                const checked = event.currentTarget.checked;
                setShownEdges((current) => toggleFilter(current, filter.kind, checked));
              }}
            />
          ))}
        </Group>
        <Button
          size="compact-xs"
          variant="default"
          onClick={() => {
            setSelectedKeyword(null);
            setShownNodes(nodeFilters.map((filter) => filter.kind));
            setShownEdges(edgeFilters.map((filter) => filter.kind));
          }}
        >
          Reset filters
        </Button>
        {selectedKeyword && (
          <Badge
            size="sm"
            variant="light"
            color="teal"
            rightSection={<CloseButton size="xs" aria-label="Clear keyword filter" onClick={() => setSelectedKeyword(null)} />}
          >
            {graph.nodes.find((n) => n.id === selectedKeyword)?.label ?? selectedKeyword}
          </Badge>
        )}
        <Text size="xs" c="dimmed" aria-live="polite">
          Showing {visibleNodes.length} of {graph.nodes.length} nodes · {visibleEdges.length} of {graph.edges.length} links
        </Text>
      </Group>
      {graph.truncated && <Text size="xs" c="dimmed">Showing the most recently updated articles and discussions; the graph is capped for large workspaces.</Text>}
      <div className="graph-canvas">
        <svg
          ref={svg}
          viewBox="0 0 1000 720"
          role="img"
          aria-label="Workspace graph of articles, passage notes, discussions, and keywords"
          onPointerDown={moveStart}
          onPointerMove={move}
          onPointerUp={finishMove}
          onPointerCancel={finishMove}
        >
          <defs>
            <marker id="graph-arrow" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="5" markerHeight="5" orient="auto-start-reverse">
              <path d="M 0 0 L 10 5 L 0 10 z" fill="context-stroke" />
            </marker>
          </defs>
          <g transform={`translate(${offset.x} ${offset.y}) translate(500 360) scale(${scale}) translate(-500 -360)`}>
            {visibleEdges.map((edge, index) => {
              const from = points.get(edge.source);
              const to = points.get(edge.target);
              if (!from || !to) return null;
              return (
                <line
                  key={`${edge.kind}-${edge.source}-${edge.target}-${index}`}
                  className={`graph-edge ${edge.kind}`}
                  x1={from.x}
                  y1={from.y}
                  x2={to.x}
                  y2={to.y}
                  markerEnd={edge.kind === 'tagged' ? undefined : 'url(#graph-arrow)'}
                />
              );
            })}
            {visibleNodes.map((node) => {
              const point = points.get(node.id);
              if (!point) return null;
              const isKeyword = node.kind === 'keyword';
              const actionable = node.kind === 'article' || !!node.pageId || isKeyword;
              const label = node.label.length > 24 ? `${node.label.slice(0, 23)}…` : node.label;
              const activate = () => {
                if (node.kind === 'article') onOpenPage(node.id);
                else if (node.pageId) onOpenPage(node.pageId, node.threadId);
                else if (isKeyword) setSelectedKeyword((cur) => (cur === node.id ? null : node.id));
              };
              return (
                <g
                  key={node.id}
                  className={`graph-node ${node.kind}${actionable ? ' actionable' : ''}`}
                  transform={`translate(${point.x} ${point.y})`}
                  role={actionable ? 'button' : undefined}
                  tabIndex={actionable ? 0 : undefined}
                  aria-label={actionable ? `${node.kind === 'article' ? 'Open article' : isKeyword ? 'Filter by keyword' : 'Open thread'}: ${node.label}` : undefined}
                  onClick={activate}
                  onKeyDown={(event) => {
                    if (actionable && (event.key === 'Enter' || event.key === ' ')) {
                      event.preventDefault();
                      activate();
                    }
                  }}
                >
                  <circle r={node.kind === 'article' ? 18 : node.kind === 'keyword' ? 12 : 14} fill={nodeColor(node.kind)} />
                  <text y={node.kind === 'article' ? 34 : 29} textAnchor="middle">{label}</text>
                  <title>{node.label}</title>
                </g>
              );
            })}
          </g>
        </svg>
      </div>
      <Text size="xs" c="dimmed">Arrows show references, annotations, and shared keywords. Drag to pan; use the wheel or zoom controls.</Text>
    </Stack>
  );
}
