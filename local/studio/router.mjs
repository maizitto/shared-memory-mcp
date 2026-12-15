/** Minimal GET/POST router for Memory Studio. Patterns look like "/library/fact/:collection/:id". No dependencies. */

const compile = pattern => {
  if (!pattern.startsWith('/')) throw new Error('route pattern must start with /');
  return pattern.split('/').slice(1).map(part => part.startsWith(':') ? { param: part.slice(1) } : { literal: part });
};

export function createRouter() {
  const routes = [];
  const add = (method, pattern, handler) => { routes.push({ method, pattern, parts: compile(pattern), handler }); };
  return {
    get: (pattern, handler) => add('GET', pattern, handler),
    post: (pattern, handler) => add('POST', pattern, handler),
    routes: () => routes.map(r => `${r.method} ${r.pattern}`),
    /**
     * -> { handler, params } | { methodNotAllowed: [methods] } | null.
     * Segments are compared before decoding; parameters are percent-decoded once and may not contain "/", NUL or be empty.
     */
    match(method, pathname) {
      if (!pathname.startsWith('/') || pathname.includes('\\') || pathname.includes('//')) return null;
      const segments = pathname.split('/').slice(1);
      if (segments.some(s => s === '.' || s === '..')) return null;
      const allowed = new Set();
      for (const route of routes) {
        if (route.parts.length !== segments.length) continue;
        const params = {};
        let ok = true;
        route.parts.forEach((part, i) => {
          if (!ok) return;
          if (part.literal !== undefined) { ok = part.literal === segments[i]; return; }
          let value;
          try { value = decodeURIComponent(segments[i]); } catch { ok = false; return; }
          if (!value || value.includes('/') || value.includes('\0')) { ok = false; return; }
          params[part.param] = value;
        });
        if (!ok) continue;
        if (route.method === method) return { handler: route.handler, params };
        allowed.add(route.method);
      }
      return allowed.size ? { methodNotAllowed: [...allowed] } : null;
    }
  };
}
