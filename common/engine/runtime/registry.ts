import type { RuntimeAdapter, RuntimeName } from "./types.js";

export class RuntimeRegistry {
  private readonly adapters = new Map<string, RuntimeAdapter>();

  register(adapter: RuntimeAdapter): void {
    this.adapters.set(adapter.name, adapter);
  }

  get(name: RuntimeName): RuntimeAdapter {
    const adapter = this.adapters.get(name);
    if (!adapter) throw new Error(`Runtime not registered: ${name}`);
    return adapter;
  }

  has(name: RuntimeName): boolean {
    return this.adapters.has(name);
  }

  names(): string[] {
    return [...this.adapters.keys()].sort();
  }
}
