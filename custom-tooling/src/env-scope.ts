import { AsyncLocalStorage } from "node:async_hooks";

/**
 * The environment one request carries.
 *
 * A `bots notify` call through the client CLI (`custom-tooling bots notify
 * --channel x`) is a separate process, and the route's `DISCORD_*` values
 * are in its environment, not in the service's. The client sends the names
 * it holds with the request, they are scoped to that one dispatch, and a
 * tool reads them through `envValue` the way it would read `process.env`.
 * Nothing is written to the service's own environment, so two requests
 * cannot see each other's values.
 */
const store = new AsyncLocalStorage<Record<string, string>>();

export function runWithEnv<T>(env: Record<string, string>, fn: () => T): T {
  return Object.keys(env).length === 0 ? fn() : store.run(env, fn);
}

export function envValue(name: string): string | undefined {
  const scoped = store.getStore();
  if (scoped !== undefined && Object.prototype.hasOwnProperty.call(scoped, name)) {
    return scoped[name];
  }
  return process.env[name];
}
