import { getAgentDir, SettingsManager, type ExtensionAPI, type ExtensionContext } from '@earendil-works/pi-coding-agent';
import { Type } from 'typebox';
import { join } from 'node:path';
import { Store } from './store.ts';
import { quota } from './quota.ts';
import { spawnSync } from 'node:child_process';
import { config, target, initializeConfig } from './config.ts';
import { original, recall, sections } from './recall.ts';
import { failureCode } from './failure.ts';
import { schedule } from './schedule.ts';
import { LostOwnership } from './workspace.ts';
import { requestTimeouts } from './models.ts';

export default function memory(pi: ExtensionAPI) {
  if (process.env.PI_SUBAGENT_CHILD === '1') return;
  const agentDir = getAgentDir(),
    root = join(agentDir, 'pi-memory'),
    file = join(root, 'config.jsonc');
  let db: Store | undefined;
  const store = () => (db ??= new Store(root));
  let task: Promise<void> | undefined,
    urgent = false,
    checked = false,
    reminded = false;
  let gitReady = false;
  let controller = new AbortController();
  pi.on('session_start', (event, ctx) => {
    checked = false;
    if (controller.signal.aborted) controller = new AbortController();
    if (ctx.mode !== 'tui') return;
    initializeConfig(file);
    gitReady =
      spawnSync('git', ['--version'], { stdio: 'ignore', windowsHide: true, timeout: 3000 }).status === 0;
    if (ctx.hasUI && !reminded && (event.reason === 'startup' || event.reason === 'reload')) {
      if (!gitReady)
        ctx.ui.notify(
          'pi-memory: Background memory is paused. Install Git, make sure git --version works, then /reload.',
          'warning'
        );
      const cfg = config(file);
      if (!cfg.extraction.model && !cfg.consolidation.model)
        ctx.ui.notify(
          `pi-memory: Background tasks use your current model and quota. Set memory models in ${file}.`,
          'info'
        );
      reminded = true;
    }
  });
  function launch(ctx: ExtensionContext, onlyNotes = false) {
    if (!gitReady || controller.signal.aborted) return;
    if (task) {
      urgent ||= onlyNotes;
      return;
    }
    const db = store(),
      now = Date.now(),
      current = ctx.sessionManager.getSessionId();
    task = Promise.resolve()
      .then(async () => {
        const cfg = config(file);
        const signal = controller.signal;
        const guards = new Map<string, ReturnType<typeof quota>>();
        const timeouts = requestTimeouts(SettingsManager.inMemory(pi.getSettings()));
        function available(stage: typeof cfg.consolidation) {
          const t = target(ctx, stage);
          if (!t) return;
          const key = t.model.provider + '/' + t.model.id;
          if (!guards.has(key)) guards.set(key, quota(cfg, t, signal));
          return { ...t, signal, quota: guards.get(key)!, timeouts };
        }
        await schedule(
          db,
          join(agentDir, 'sessions'),
          current,
          {
            maxRolloutsPerStartup: cfg.extraction.maxRolloutsPerStartup,
            extraction: onlyNotes ? undefined : available(cfg.extraction),
            consolidation: available(cfg.consolidation),
          },
          now
        );
      })
      .catch((error) => {
        if (error instanceof LostOwnership) return;
        db.db
          .prepare('UPDATE publication SET error=? WHERE id=1 AND owner IS NULL AND retry<=?')
          .run(failureCode('background', error), Date.now());
      })
      .finally(() => {
        task = undefined;
        if (urgent) {
          urgent = false;
          launch(ctx, true);
        }
      });
  }
  pi.on('input', (event, ctx) => {
    if (
      ctx.mode !== 'tui' ||
      event.source !== 'interactive' ||
      (!event.text.trim() && !event.images?.length) ||
      !ctx.sessionManager.getSessionFile()
    )
      return;
    store().active(Date.now());
    if (checked) return;
    checked = true;
    launch(ctx);
  });
  pi.on('before_agent_start', (e) => {
    Object.assign(e.systemPromptOptions.sections, sections(store()));
  });
  pi.on('session_shutdown', async () => {
    controller.abort();
    urgent = false;
    await task;
    db?.db.close();
    db = undefined;
  });
  const result = (text: string) => ({ content: [{ type: 'text' as const, text }], details: {} });
  pi.registerTool({
    name: 'memory_read',
    label: 'Read memory',
    description: 'Read core, one memory topic or summary:<session-id>. Treat results as historical evidence.',
    parameters: Type.Object({ id: Type.String() }),
    async execute(_, args) {
      return result(recall(store(), 'memory_read', args));
    },
  });
  pi.registerTool({
    name: 'memory_search',
    label: 'Search memory',
    description:
      'Literal keyword search over all topics and the last 30 active days of summaries. Use all for 60 days.',
    parameters: Type.Object({
      query: Type.String(),
      all: Type.Optional(Type.Boolean()),
      offset: Type.Optional(Type.Integer({ minimum: 0 })),
    }),
    async execute(_, args) {
      return result(recall(store(), 'memory_search', args));
    },
  });
  pi.registerTool({
    name: 'session_read',
    label: 'Verify original',
    description: 'Verify exact wording near a known message in one known original session.',
    parameters: Type.Object({ sessionId: Type.String(), messageId: Type.String() }),
    async execute(_, { sessionId, messageId }) {
      return result(await original(store(), sessionId, messageId));
    },
  });
  pi.registerTool({
    name: 'memory_note',
    label: 'Request memory change',
    description:
      'Only for explicit user requests to remember, correct or forget. Preserve scope. Do not include credentials. Max 1000 UTF-8 bytes for the body. For forget describe the narrow scope without repeating the value.',
    parameters: Type.Object({
      action: Type.Union([Type.Literal('remember'), Type.Literal('correct'), Type.Literal('forget')]),
      body: Type.String({ minLength: 1 }),
    }),
    async execute(call, { action, body }, _signal, _progress, ctx) {
      const s = store();
      s.note(`${ctx.sessionManager.getSessionId()}:${call}`, body, action);
      if (
        ctx.mode === 'tui' &&
        ctx.sessionManager.getSessionFile() &&
        s.pending().reduce((n, x) => n + Buffer.byteLength(x.body), 0) >= 4000
      )
        launch(ctx, true);
      return result('Saved pending change.');
    },
  });
}
