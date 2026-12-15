import { registerExtension, unregisterExtension } from 'lively.resources';
import { registerObjectDBResource } from 'lively.storage/objectdb-resource.js';

export async function registerDesktopResources () {
  if (!globalThis.livelyNative) return;
  const extension = await livelyNative.fileExtension();
  unregisterExtension(extension.name);
  // Explicit priority ensures the native implementation stays first even if
  // live editing re-registers default resource extensions.
  registerExtension({ ...extension, name: 'lively.desktop.file', priority: 100 });
  registerObjectDBResource(livelyNative.request);
}
