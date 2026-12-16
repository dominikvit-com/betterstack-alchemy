/** RFC 6902 JSON Patch, applied in place: how `spec/patches/openapi/<api>/*.json` fix a document. */

type Json = any;

const unescapePointer = (segment: string) => segment.replace(/~1/g, "/").replace(/~0/g, "~");

const pointer = (p: string): string[] =>
  p === "" ? [] : p.replace(/^\//, "").split("/").map(unescapePointer);

const parentOf = (doc: Json, segments: string[]): [Json, string] => {
  let current = doc;
  for (const segment of segments.slice(0, -1)) {
    current = Array.isArray(current) ? current[Number(segment)] : current?.[segment];
    if (current === undefined) throw new Error(`json-patch: no parent at /${segments.join("/")}`);
  }
  return [current, segments[segments.length - 1]!];
};

const getAt = (doc: Json, p: string): Json => {
  let current = doc;
  for (const segment of pointer(p)) {
    current = Array.isArray(current) ? current[Number(segment)] : current?.[segment];
  }
  return current;
};

/** Apply RFC 6902 operations in place. */
export const applyPatch = (doc: Json, operations: readonly Json[]): void => {
  for (const op of operations) {
    const segments = pointer(op.path);
    switch (op.op) {
      case "add": {
        const [parent, key] = parentOf(doc, segments);
        if (Array.isArray(parent)) {
          if (key === "-") parent.push(structuredClone(op.value));
          else parent.splice(Number(key), 0, structuredClone(op.value));
        } else parent[key] = structuredClone(op.value);
        break;
      }
      case "replace": {
        const [parent, key] = parentOf(doc, segments);
        if (!(key in parent)) throw new Error(`json-patch: replace of missing ${op.path}`);
        parent[key] = structuredClone(op.value);
        break;
      }
      case "remove": {
        const [parent, key] = parentOf(doc, segments);
        if (!(key in parent)) throw new Error(`json-patch: remove of missing ${op.path}`);
        if (Array.isArray(parent)) parent.splice(Number(key), 1);
        else delete parent[key];
        break;
      }
      case "copy":
      case "move": {
        const value = structuredClone(getAt(doc, op.from));
        if (op.op === "move") applyPatch(doc, [{ op: "remove", path: op.from }]);
        applyPatch(doc, [{ op: "add", path: op.path, value }]);
        break;
      }
      case "test": {
        if (JSON.stringify(getAt(doc, op.path)) !== JSON.stringify(op.value)) {
          throw new Error(`json-patch: test failed at ${op.path}`);
        }
        break;
      }
      default:
        throw new Error(`json-patch: unknown op ${String(op.op)}`);
    }
  }
};
