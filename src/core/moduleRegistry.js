import config from '../config/env.js';

/**
 * Modular Monolith Composition & Dependency Registry
 *
 * Composes independent business modules inside a single Express application
 * and single PostgreSQL database without distributed microservices or cross-module
 * private repository coupling.
 */
export function parseDisabledModules(raw = config.modules.disabledModules) {
  if (!raw) return new Set();
  if (Array.isArray(raw)) {
    return new Set(raw.map((name) => String(name).trim().toLowerCase()).filter(Boolean));
  }
  return new Set(
    String(raw)
      .split(',')
      .map((name) => name.trim().toLowerCase())
      .filter(Boolean),
  );
}

/**
 * Validates module dependency graph:
 * - Detects duplicate module names
 * - Detects missing dependencies
 * - Prevents disabling foundational modules depended on by active modules
 * - Detects circular dependencies via DFS topological sort
 */
export function resolveModuleOrder(allModules, disabledSet = new Set()) {
  const byName = new Map();
  const disabled = [];

  for (const mod of allModules) {
    if (!mod || !mod.name) {
      throw new Error('[ModuleRegistry] Every module must declare a unique "name"');
    }
    const key = mod.name.toLowerCase();
    if (byName.has(key)) {
      throw new Error(`[ModuleRegistry] Duplicate module name: ${mod.name}`);
    }
    if (disabledSet.has(key)) {
      if (mod.foundational) {
        throw new Error(
          `[ModuleRegistry] Cannot disable foundational module "${mod.name}"`,
        );
      }
      disabled.push(mod.name);
      continue;
    }
    byName.set(key, mod);
  }

  // Validate dependencies & topological sort (DFS cycle detection)
  const visited = new Map(); // key -> 'visiting' | 'visited'
  const ordered = [];

  const visit = (key, chain = []) => {
    const state = visited.get(key);
    if (state === 'visited') return;
    if (state === 'visiting') {
      throw new Error(
        `[ModuleRegistry] Circular module dependency detected: ${[...chain, key].join(' -> ')}`,
      );
    }

    const mod = byName.get(key);
    visited.set(key, 'visiting');

    for (const dep of mod.dependsOn || []) {
      const depKey = dep.toLowerCase();
      if (!byName.has(depKey)) {
        const reason = disabledSet.has(depKey) ? 'is disabled' : 'is not registered';
        throw new Error(
          `[ModuleRegistry] Active module "${mod.name}" depends on "${dep}", which ${reason}`,
        );
      }
      visit(depKey, [...chain, key]);
    }

    visited.set(key, 'visited');
    ordered.push(mod);
  };

  for (const key of byName.keys()) {
    visit(key, []);
  }

  return { ordered, disabled };
}

export async function composeModules(app, modules, options = {}) {
  const disabledSet = options.disabledModules || parseDisabledModules();
  const { ordered, disabled } = resolveModuleOrder(modules, disabledSet);

  const context = {
    sequelize: options.sequelize,
    services: {},
    metadata: {
      enabled: ordered.map((m) => m.name),
      disabled,
      foundational: ordered.filter((m) => m.foundational).map((m) => m.name),
      optional: ordered.filter((m) => !m.foundational).map((m) => m.name),
      dependencyMap: Object.fromEntries(
        ordered.map((m) => [m.name, m.dependsOn || []]),
      ),
    },
    getService(moduleName) {
      return context.services[moduleName.toLowerCase()] || null;
    },
  };

  // Phase 1: Initialize models, associations, and public module interfaces
  for (const mod of ordered) {
    if (typeof mod.initialize === 'function') {
      const publicApi = await mod.initialize(context);
      if (publicApi) {
        context.services[mod.name.toLowerCase()] = publicApi;
      }
    }
  }

  // Phase 2: Register HTTP routes on the shared Express app
  for (const mod of ordered) {
    if (typeof mod.registerRoutes === 'function') {
      mod.registerRoutes(app, context);
    }
  }

  // Introspection endpoint for authenticated operational/frontend module discovery
  const guard = options.authMiddleware ? [options.authMiddleware] : [];
  app.get('/system/modules', ...guard, (req, res) => {
    res.locals.noCache = true;
    res.status(200).json({
      success: true,
      data: context.metadata,
    });
  });

  return context;
}
