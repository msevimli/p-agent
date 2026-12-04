/**
 * plugins/hello-dashboard/index.js — reference backend entry.
 *
 * module.exports = { register(ctx), onDisable(), tools }.
 * register(ctx) may return an Express Router (sync or as a Promise); it is
 * hot-swapped on enable/reload and mounted under /api/plugins/hello-dashboard/…
 * Every failure inside here is caught by the Plugin Manager and surfaces as
 * a status:'error' badge — it can never take p-agent down.
 */
'use strict';

module.exports = {
  /**
   * Called on boot (when enabled), enable and reload. ctx exposes:
   *   ctx.id, ctx.manifest / ctx.plugin, ctx.app (Express app), ctx.config,
   *   ctx.log(msg), ctx.settings() (merged saved settings), ctx.setSetting(),
   *   ctx.createRouter() (a fresh Express Router), ctx.agent.runAgentSession()
   */
  register(ctx) {
    ctx.log('register() called — mounting /api/plugins/hello-dashboard/…');
    const router = ctx.createRouter();
    const startedAt = Date.now();

    router.get('/info', (_req, res) => {
      const s = ctx.settings();
      res.json({
        ok: true,
        plugin: ctx.id,
        greeting: s.greeting || 'hello',
        uptimeMs: Date.now() - startedAt,
        enabledTools: ['hello_world'],
      });
    });

    // Settings saved from the dashboard are immediately visible here:
    // ctx.settings() re-merges persisted values on every call.
    return router;
  },

  /**
   * Optional: runs best-effort on disable/reload/uninstall. Exceptions are
   * swallowed and logged by the manager (isolation contract).
   */
  onDisable() {
    console.log('[plugin:hello-dashboard] disabled — released runtime');
  },

  /**
   * Agent callables. They join the shared tool registry on load and leave
   * on unload. The model only sees them once the tool name is mentioned in
   * a user message (selectTools explicit-mention rule) — the llama.cpp KV
   * prefix stays byte-stable otherwise.
   */
  tools: [
    {
      name: 'hello_world',
      description:
        'Greets using the hello-dashboard plugin settings. Call when the user greets the agent, or to demonstrate a plugin-provided tool. Returns the configured greeting text and a timestamp.',
      parameters: { type: 'object', properties: {}, required: [] },
      async execute(args, ctx) {
        const s = ctx.settings();
        return {
          greeting: s.greeting || 'Hello from the Hello Dashboard plugin!',
          timestamp: new Date().toISOString(),
        };
      },
    },
  ],
};