import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { SECRET_RULES } from '../memory/secret-guard.js';
import type { FlowActor, FlowExportFormat, FlowExportResult, FlowNode, ProjectFlowGraph } from './types.js';

const COLORS: Record<FlowActor, string> = {
  human: '#F5A623', claude: '#E5855E', codex: '#19C37D', agy: '#5B9BFF', git: '#9B8AFF', chorus: '#C4CDD8',
};
const XML: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' };
const xml = (value: string) => value.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\uFFFE\uFFFF]/g, '�').replace(/[&<>"']/g, char => XML[char]);
const regex = (value: string) => value.replace(/[.*+?^$(){}|[\]\\]/g, '\\$&');

function redactGraph(graph: ProjectFlowGraph) {
  let redactedSecrets = 0;
  const rules = [
    /-----BEGIN ([A-Z ]*PRIVATE KEY)-----[\s\S]*?-----END \1-----/g,
    ...SECRET_RULES.map(rule => new RegExp(rule.pattern.source, rule.pattern.flags + 'g')),
  ];
  const home = homedir().replace(/[\\/]+$/, '');
  const homeSegments = home.split(/[\\/]/).map(segment => regex(segment)).join('[\\\\/]');
  const urlHome = regex(home.split(/[\\/]/).map((segment, index) => index === 0 && /^[a-z]:$/i.test(segment) ? segment : encodeURIComponent(segment)).join('/'));
  const boundary = /(?=$|[\\/%\s"'<>\]:?#)},])/u.source;
  const homeRules = [...new Set([homeSegments, urlHome])].filter(Boolean)
    .map(source => new RegExp('(?<![\\p{L}\\p{N}_.])' + source + boundary, process.platform === 'win32' ? 'giu' : 'gu'));
  const redact = (value: string, count: boolean) => {
    let text = value;
    for (const pattern of rules) {
      text = text.replace(pattern, () => {
        if (count) redactedSecrets++;
        return '[REDACTED]';
      });
    }
    for (const rule of homeRules) text = text.replace(rule, '[HOME]');
    return text;
  };
  const identities = new Map<string, string>();
  const ids = new Set([graph.project.projectId, ...graph.nodes.map(node => node.id), ...graph.edges.map(edge => edge.id),
    ...graph.lanes.map(lane => lane.id), ...graph.waves.map(wave => wave.id)]);
  const used = new Set(ids);
  for (const id of ids) {
    const cleaned = redact(id, false);
    if (id === cleaned) continue;
    let unique = cleaned;
    for (let suffix = 2; used.has(unique); suffix++) unique = cleaned + ':' + suffix;
    used.add(unique);
    identities.set(id, unique);
  }
  const walk = (value: unknown): unknown => {
    if (typeof value === 'string') {
      const cleaned = redact(value, true);
      return identities.get(value) ?? cleaned;
    }
    if (Array.isArray(value)) return value.map(walk);
    if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, item]) => [redact(key, true), walk(item)]));
    return value;
  };
  return { graph: walk(graph) as ProjectFlowGraph, redactedSecrets };
}

function mermaid(graph: ProjectFlowGraph): string {
  const group = (node: FlowNode) => {
    if (node.kind === 'burst_wave') return 'Waves';
    const kind = graph.lanes.find(lane => lane.id === node.laneId)?.kind;
    return kind === 'human' ? 'Human' : kind === 'git' ? 'Git' : kind === 'artifacts' ? 'Artifacts' : 'Sessions';
  };
  const escape = (value: string) => value.replace(/\s+/g, ' ').replace(/[#<>"&\x00-\x1f]/g, char => '#' + char.charCodeAt(0) + ';');
  const labels = new Map(graph.nodes.map((node, index) => [node.id, 'n' + index]));
  const lines = ['flowchart LR'];
  for (const section of ['Human', 'Sessions', 'Waves', 'Artifacts', 'Git']) {
    lines.push(`  subgraph sg_${section}["${section}"]`);
    for (const node of graph.nodes) if (group(node) === section) lines.push(`    ${labels.get(node.id)}["${escape(node.label)}"]`);
    lines.push('  end');
  }
  for (const edge of graph.edges) {
    const from = labels.get(edge.from);
    const to = labels.get(edge.to);
    if (from && to) lines.push(`  ${from} ${edge.confidence === 'exact' ? '-->' : '-.->'}|"${edge.kind}"| ${to}`);
  }
  return lines.join('\n') + '\n';
}

function svg(graph: ProjectFlowGraph): string {
  const width = 1440;
  const xStart = 205;
  const xEnd = width - 180;
  const duration = Math.max(1, graph.timeRange.maxAt - graph.timeRange.minAt);
  const xAt = (at: number) => Math.round(xStart + (xEnd - xStart) * Math.max(0, at - graph.timeRange.minAt) / duration);
  const positions = new Map<string, { x: number; y: number; width: number }>();
  const rows: string[] = [];
  const items: string[] = [];
  let y = 96;
  for (const lane of graph.lanes) {
    const ends: number[] = [];
    for (const node of graph.nodes.filter(node => node.laneId === lane.id).sort((a, b) => a.at - b.at)) {
      const x = xAt(node.at);
      const label = Array.from(node.label).slice(0, 22).join('');
      const pill = node.kind === 'burst_wave';
      const w = Math.min(168, Math.max(pill ? 108 : 48, label.length * 7 + 18));
      let row = ends.findIndex(end => end + 5 <= x);
      if (row < 0) row = ends.length;
      ends[row] = x + w;
      const center = y + 21 + row * 29;
      positions.set(node.id, { x, y: center, width: w });
      const color = COLORS[node.actor] ?? COLORS.chorus;
      items.push(`<g><title>${xml([node.label, node.summary].filter(Boolean).join('\n'))}</title><rect x="${x}" y="${center - 11}" width="${w}" height="22" rx="${pill ? 11 : 4}" fill="#23262D" stroke="${color}"/><text x="${x + 7}" y="${center + 4}" fill="${color}">${xml(label)}</text></g>`);
    }
    const height = Math.max(48, 14 + ends.length * 29);
    const color = COLORS[lane.actor] ?? COLORS.chorus;
    rows.push(`<rect x="8" y="${y}" width="${width - 16}" height="${height}" fill="${lane.kind === 'git' ? '#211B36' : lane.order % 2 ? '#191A1F' : '#1D1F24'}"/><text x="22" y="${y + 23}" fill="${color}">${xml(lane.label)}</text>`);
    if (lane.kind === 'git') rows.push(`<path d="M ${xStart} ${y + 21} H ${width - 20}" stroke="${color}" stroke-opacity=".3" stroke-width="8"/>`);
    y += height + 3;
  }
  const links: string[] = [];
  for (const edge of graph.edges) {
    const from = positions.get(edge.from);
    const to = positions.get(edge.to);
    if (!from || !to) continue;
    const x1 = from.x + from.width;
    const x2 = to.x;
    const midpoint = (x1 + x2) / 2;
    const dash = edge.confidence === 'inferred' ? '2 5' : edge.confidence === 'strong' ? '6 3' : '';
    const color = edge.kind.startsWith('git_') || edge.kind === 'file_to_commit' ? COLORS.git : '#C4CDD8';
    links.push(`<path d="M ${x1} ${from.y} C ${midpoint} ${from.y}, ${midpoint} ${to.y}, ${x2} ${to.y}" fill="none" stroke="${color}" stroke-opacity="${edge.optional ? '.18' : '.52'}"${dash ? ' stroke-dasharray="' + dash + '"' : ''} marker-end="url(#arrow)"><title>${xml(edge.confidence + ' · ' + edge.evidence)}</title></path>`);
  }
  const colorLegend = [['Human', COLORS.human], ['Claude', COLORS.claude], ['Codex', COLORS.codex], ['Antigravity', COLORS.agy], ['Git', COLORS.git]]
    .map(([label, color], index) => `<circle cx="${25 + 113 * index}" cy="57" r="4" fill="${color}"/><text x="${35 + 113 * index}" y="61" fill="${color}">${label}</text>`).join('');
  const edgeLegend = ['exact', 'strong', 'inferred'].map((label, i) => {
    const x = 640 + 115 * i;
    return `<path d="M ${x} 57 h28" stroke="#C4CDD8" stroke-dasharray="${['none', '6 3', '2 5'][i]}"/><text x="${x + 35}" y="61" fill="#C4CDD8">${label}</text>`;
  }).join('');
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${y + 8}" viewBox="0 0 ${width} ${y + 8}" font-family="system-ui, sans-serif" font-size="12" role="img"><title>${xml(graph.project.name)}</title><defs><marker id="arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="5" markerHeight="5" orient="auto"><path fill="context-stroke" d="M 0 0 L 10 5 L 0 10 z"/></marker></defs><rect width="100%" height="100%" fill="#141518"/><text x="22" y="34" font-size="20" fill="#F6F7F9">${xml(graph.project.name)}</text>${colorLegend}${edgeLegend}${rows.join('')}${links.join('')}${items.join('')}</svg>`;
}

function html(graph: ProjectFlowGraph, assetsDir?: string): string {
  const safeJson = JSON.stringify(graph).replace(/[<>&\u2028\u2029]/g, char => '\\u' + char.charCodeAt(0).toString(16).padStart(4, '0'));
  const data = '<script id="chorus-flow-data" type="application/json">' + safeJson + '</script>';
  const read = (name: string) => readFileSync(assetsDir ? path.join(assetsDir, name) : new URL('../../desktop/Chorus.Desktop/Assets/flow/' + name, import.meta.url), 'utf8');
  try {
    // 「改动」视图只看本机当下的状态，不跟着导出
    let page = read('index.html').replace(/<link\b[^>]*\bhref="changes\.css"[^>]*>\s*/i, '').replace(/<script\b[^>]*\bsrc="changes\.js"[^>]*>\s*<\/script\s*>\s*/i, '');
    const css = read('flow.css').replace(/<\/style/gi, '<\\/style');
    const js = read('flow.js').replace(/<\/script/gi, '<\\/script');
    const dataTag = /<script\b[^>]*\bid=["']chorus-flow-data["'][^>]*>[\s\S]*?<\/script\s*>/i;
    if (dataTag.test(page)) page = page.replace(dataTag, () => data);
    else if (/<\/head>/i.test(page)) page = page.replace(/<\/head>/i, () => data + '</head>');
    else page = data + page;
    const style = /<link\b(?=[^>]*\bhref=["'](?:\.\/)?flow\.css(?:\?[^"']*)?["'])[^>]*>/i;
    if (style.test(page)) page = page.replace(style, () => '<style>' + css + '</style>');
    else page = page.replace(/<\/head>/i, () => '<style>' + css + '</style></head>');
    const script = /<script\b(?=[^>]*\bsrc=["'](?:\.\/)?flow\.js(?:\?[^"']*)?["'])[^>]*>\s*<\/script\s*>/i;
    const inline = '<script>' + js + '</script>';
    return script.test(page) ? page.replace(script, () => inline) : page.replace(/<\/body>/i, () => inline + '</body>');
  } catch {
    return `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>${xml(graph.project.name)} · Chorus Flow</title><style>html{color-scheme:dark;background:#141518}body{margin:0;overflow:auto}svg{display:block}</style><body>${data}${svg(graph)}</body></html>`;
  }
}

export function exportFlowGraph(graph: ProjectFlowGraph, format: FlowExportFormat, opts: { redact?: boolean; assetsDir?: string } = {}): FlowExportResult {
  // The working tree may include unrelated, untracked files. Keep that list local.
  const { workingChanges: _, ...snapshot } = graph;
  const result = opts.redact !== false ? redactGraph(snapshot) : { graph: snapshot, redactedSecrets: 0 };
  const clean = result.graph;
  const name = clean.project.name.replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').replace(/[. ]+$/, '').slice(0, 80) || 'project';
  let content: string;
  switch (format) {
    case 'json': content = JSON.stringify(clean, null, 2) + '\n'; break;
    case 'mermaid': content = mermaid(clean); break;
    case 'svg': content = svg(clean); break;
    case 'html': content = html(clean, opts.assetsDir); break;
    default: throw new Error('Unsupported Flow export format');
  }
  return { format, content, redactedSecrets: result.redactedSecrets, suggestedName: `${name}-flow.${format === 'mermaid' ? 'mmd' : format}` };
}
