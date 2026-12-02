/** Shared constants and paths for webcli. */
import os from "node:os";
import path from "node:path";

/** The extension's daemon address is compiled into it; overriding it means the bridge stops working. */
export const DEFAULT_PORT = 19825;

export function resolvePort() {
  const raw = process.env.WEBCLI_PORT;
  const port = Number(raw);
  if (Number.isInteger(port) && port > 0 && port < 65536) return port;
  return DEFAULT_PORT;
}

export const HOME = process.env.WEBCLI_HOME || path.join(os.homedir(), ".webcli");

export const paths = {
  home: HOME,
  pid: path.join(HOME, "daemon.pid"),
  log: path.join(HOME, "daemon.log"),
  cache: path.join(HOME, "cache"),
  /** user-created adapters: <site>/<command>.mjs */
  clis: path.join(HOME, "clis"),
};
