/**
 * Syntax themes after Better Stack's docs code blocks (token colours measured
 * with getComputedStyle; see src/styles/theme.css): near-monochrome text,
 * brand blue for keywords, functions, flags, numbers and constants, muted
 * strings and comments. Comment/string shades are darkened in light mode for
 * AA contrast. Written as VS Code themes for Expressive Code.
 */
const theme = (type, c) => ({
  name: `betterstack-docs-${type}`,
  type,
  colors: {
    "editor.background": c.bg,
    "editor.foreground": c.fg,
    "terminal.background": c.bg,
    "terminal.foreground": c.fg,
    "editorGroupHeader.tabsBackground": c.frame,
    "tab.activeBackground": c.frame,
    "tab.activeForeground": c.muted,
    "titleBar.activeBackground": c.frame,
    "titleBar.activeForeground": c.muted,
  },
  tokenColors: [
    { scope: ["comment", "punctuation.definition.comment"], settings: { foreground: c.comment } },
    {
      scope: ["string", "string.quoted", "string.template", "punctuation.definition.string"],
      settings: { foreground: c.string },
    },
    {
      scope: [
        "keyword",
        "storage",
        "storage.type",
        "storage.modifier",
        "keyword.control",
        "keyword.operator.new",
        "entity.name.function",
        "support.function",
        "meta.function-call entity.name.function",
        "variable.parameter",
        "constant.numeric",
        "constant.language",
        "constant.other",
        "support.constant",
        "variable.other.option",
        "entity.name.command",
      ],
      settings: { foreground: c.accent },
    },
    { scope: ["punctuation", "meta.brace", "keyword.operator"], settings: { foreground: c.punct } },
    {
      scope: ["entity.name.type", "entity.name.class", "support.class", "support.type"],
      settings: { foreground: c.type },
    },
    {
      scope: [
        "variable",
        "variable.other",
        "meta.object-literal.key",
        "support.type.property-name",
        "entity.name.tag",
      ],
      settings: { foreground: c.fg },
    },
    {
      scope: ["markup.inserted", "punctuation.definition.inserted"],
      settings: { foreground: c.inserted },
    },
    {
      scope: ["markup.deleted", "punctuation.definition.deleted"],
      settings: { foreground: c.deleted },
    },
  ],
});

export const betterStackDark = theme("dark", {
  bg: "#0b0c14",
  frame: "#13141f",
  fg: "#c9d3ee",
  muted: "#8a93ad",
  accent: "#98a4f7",
  string: "#b8bfd1",
  comment: "#8a93ad",
  punct: "#a5aec4",
  type: "#e1e5f0",
  inserted: "#00af79",
  deleted: "#ef7d97",
});

export const betterStackLight = theme("light", {
  bg: "#ffffff",
  frame: "#f4f5f8",
  fg: "#3b4254",
  muted: "#646e87",
  accent: "#5b63d3",
  string: "#4e576e",
  comment: "#646e87",
  punct: "#4e576e",
  type: "#121826",
  inserted: "#007a55",
  deleted: "#a3304c",
});
