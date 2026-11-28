// The daemon's debug log: VM and link changes, session moves, and every MCP tool call passing through this computer's gateway.
import path from "node:path";
import { makeDebugLog } from "../shared/debuglog.js";
import { RUN_DIR } from "./config.js";

export const debug = makeDebugLog(path.join(RUN_DIR, "logs", "daemon.jsonl"));
