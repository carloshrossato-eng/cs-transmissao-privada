/**
 * Complementos para navegadores antigos — principalmente a WebView de TV Box Android
 * que nunca foi atualizada (Chrome 6x/7x). A sintaxe nova já é convertida no build
 * (vite.config.ts); aqui ficam as funções que não existiam. Este arquivo roda antes de tudo.
 */
const g = (typeof self !== 'undefined' ? self : window) as any;
if (typeof g.globalThis === 'undefined') g.globalThis = g; // Chrome < 71

const O = Object as any;
if (!O.fromEntries) {
  // Chrome < 73
  O.fromEntries = (entries: Iterable<[PropertyKey, unknown]>) => {
    const o: Record<PropertyKey, unknown> = {};
    for (const [k, v] of entries) o[k] = v;
    return o;
  };
}

const ap = Array.prototype as any;
if (!ap.flat) {
  // Chrome < 69
  Object.defineProperty(ap, 'flat', {
    configurable: true,
    writable: true,
    value: function flat(this: unknown[], depth = 1): unknown[] {
      return depth < 1 ? this.slice() : this.reduce<unknown[]>((acc, v) => acc.concat(Array.isArray(v) ? (flat as any).call(v, depth - 1) : v), []);
    },
  });
}
if (!ap.flatMap) {
  Object.defineProperty(ap, 'flatMap', {
    configurable: true,
    writable: true,
    value: function (this: unknown[], fn: (v: unknown, i: number, a: unknown[]) => unknown, thisArg?: unknown) {
      return ap.flat.call(this.map(fn, thisArg), 1);
    },
  });
}

const ep = Element.prototype as any;
if (!ep.replaceChildren) {
  // Chrome < 86
  ep.replaceChildren = function (this: Element, ...nodes: Array<Node | string>) {
    while (this.firstChild) this.removeChild(this.firstChild);
    this.append(...nodes);
  };
}
