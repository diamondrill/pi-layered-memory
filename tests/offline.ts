import { join } from 'node:path';
import { ModelRegistry, ModelRuntime } from '@earendil-works/pi-coding-agent';
import { fauxProvider } from '@earendil-works/pi-ai';

export async function offlineWorker(root: string) {
  const runtime = await ModelRuntime.create({
    authPath: join(root, 'auth.json'),
    modelsPath: null,
    modelsStorePath: join(root, 'models'),
    refreshOnCreate: false,
  });
  const provider = fauxProvider({ models: [{ id: 'offline', contextWindow: 128000 }] });
  runtime.registerNativeProvider(provider.provider);
  const target = {
    registry: new ModelRegistry(runtime),
    model: provider.getModel(),
    thinking: 'low' as const,
  };
  return { provider, target };
}
