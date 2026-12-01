/** A minimal element factory for satori (it takes React-element-shaped objects; no React needed). */
export interface Node {
  type: string;
  props: Record<string, unknown> & { children?: Child | Child[] };
}
export type Child = Node | string;

export const h = (
  type: string,
  props: Record<string, unknown>,
  ...children: (Child | false | undefined)[]
): Node => {
  const kids = children.filter((c): c is Child => c !== false && c !== undefined);
  return { type, props: kids.length ? { ...props, children: kids } : props };
};
