import path from 'node:path';

/**
 * Regra local: dentro de packages/core/src, um módulo só pode importar outro
 * pela API pública (pasta do módulo ou seu index). Ver docs/development/development-guidelines.md.
 */
const CORE_SRC = `${path.sep}packages${path.sep}core${path.sep}src${path.sep}`;
const PUBLIC_ENTRIES = new Set(['', 'index', 'index.ts', 'index.js']);

function moduleOf(relPath) {
  const [first, ...rest] = relPath.split(path.sep);
  return { name: first, rest: rest.join(path.sep) };
}

export const moduleBoundaries = {
  meta: {
    type: 'problem',
    messages: {
      internal:
        "Import interno de outro módulo ('{{target}}'). Use a API pública: '{{publicPath}}'.",
    },
    schema: [],
  },
  create(context) {
    const filename = context.filename;
    const idx = filename.indexOf(CORE_SRC);
    if (idx === -1) return {};
    const srcRoot = filename.slice(0, idx + CORE_SRC.length);
    const from = moduleOf(path.relative(srcRoot, filename));

    function check(node, source) {
      if (typeof source !== 'string' || !source.startsWith('.')) return;
      const abs = path.resolve(path.dirname(filename), source);
      const rel = path.relative(srcRoot, abs);
      if (rel.startsWith('..') || path.isAbsolute(rel)) return;
      const to = moduleOf(rel);
      if (to.name === from.name || to.rest === undefined) return;
      if (PUBLIC_ENTRIES.has(to.rest)) return;
      context.report({
        node,
        messageId: 'internal',
        data: { target: rel, publicPath: to.name },
      });
    }

    return {
      ImportDeclaration: (n) => check(n, n.source.value),
      ExportNamedDeclaration: (n) => n.source && check(n, n.source.value),
      ExportAllDeclaration: (n) => check(n, n.source.value),
      ImportExpression: (n) => n.source.type === 'Literal' && check(n, n.source.value),
    };
  },
};

export default { rules: { 'module-boundaries': moduleBoundaries } };
