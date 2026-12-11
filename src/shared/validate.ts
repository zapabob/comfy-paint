// Workflow validation and topological sorting (ComfyUI semantics), shared by
// the API server, executor and tests.
import { NODE_MAP } from './nodes.js';

export interface GraphInput {
  class_type: string;
  inputs: Record<string, unknown>;
}

export type PromptGraph = Record<string, GraphInput>;

export interface ValidationError {
  nodeId: string;
  message: string;
}

const LINK_TYPES = new Set(['IMAGE', 'MASK', 'STRING', 'INT', 'FLOAT', 'COLORS']);

/** returns list of errors (empty = valid). Also returns which referenced images are missing. */
export function validatePrompt(prompt: PromptGraph, uploadedFiles: string[] = []): { errors: ValidationError[]; missingImages: string[] } {
  const errors: ValidationError[] = [];
  const missingImages: string[] = [];
  if (!prompt || typeof prompt !== 'object' || Object.keys(prompt).length === 0) {
    return { errors: [{ nodeId: '', message: 'Prompt has no nodes' }], missingImages };
  }
  let hasOutputNode = false;
  for (const [id, node] of Object.entries(prompt)) {
    const def = NODE_MAP[node?.class_type];
    if (!def) {
      errors.push({ nodeId: id, message: `unknown class_type: ${node?.class_type}` });
      continue;
    }
    if (def.output.length === 0) hasOutputNode = true;
    node.inputs = node.inputs ?? {};
    for (const spec of def.input) {
      if (spec.type === 'IMAGE' || spec.type === 'MASK') {
        const link = node.inputs[spec.name];
        if (link === undefined) { errors.push({ nodeId: id, message: `Required input is missing: ${spec.name}` }); continue; }
        if (link === null) continue;
        if (Array.isArray(link)) {
          const [refId] = link as [string, number];
          if (!prompt[refId]) errors.push({ nodeId: id, message: `input ${spec.name} refers to missing node ${refId}` });
          else {
            const refDef = NODE_MAP[prompt[refId]?.class_type];
            if (!refDef || !refDef.output.some(o => o.type === spec.type)) {
              errors.push({ nodeId: id, message: `type mismatch on ${spec.name}: node ${refId} does not output ${spec.type}` });
            }
          }
        }
      } else if (node.inputs[spec.name] === undefined && spec.default !== undefined) {
        node.inputs[spec.name] = spec.default;
      } else if (node.inputs[spec.name] === undefined) {
        errors.push({ nodeId: id, message: `Required input is missing: ${spec.name}` });
      }
      if (spec.type === 'COMBO' && spec.name === 'image') {
        const v = node.inputs[spec.name];
        if (typeof v === 'string' && v && !uploadedFiles.includes(v)) missingImages.push(v);
      }
    }
  }
  if (!hasOutputNode) errors.push({ nodeId: '', message: 'Prompt has no outputs' });
  return { errors, missingImages };
}

/** Kahn topological order; throws on cycle. */
export function topoSort(prompt: PromptGraph): string[] {
  const indeg = new Map<string, number>();
  const dependents = new Map<string, string[]>();
  for (const id of Object.keys(prompt)) { indeg.set(id, 0); dependents.set(id, []); }
  for (const [id, node] of Object.entries(prompt)) {
    for (const v of Object.values(node.inputs ?? {})) {
      if (Array.isArray(v) && prompt[v[0] as string]) {
        indeg.set(id, (indeg.get(id) ?? 0) + 1);
        dependents.get(v[0] as string)!.push(id);
      }
    }
  }
  const queue = [...indeg.entries()].filter(([, d]) => d === 0).map(([id]) => id);
  const order: string[] = [];
  while (queue.length) {
    const id = queue.shift()!;
    order.push(id);
    for (const dep of dependents.get(id) ?? []) {
      const d = (indeg.get(dep) ?? 0) - 1;
      indeg.set(dep, d);
      if (d === 0) queue.push(dep);
    }
  }
  if (order.length !== Object.keys(prompt).length) throw new Error('workflow contains a cycle');
  return order;
}
