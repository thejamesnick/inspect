#!/usr/bin/env node
// Inspect entrypoint.
//   inspect-mcp                 thin stdio MCP proxy (what OpenCode launches; ensures one shared daemon)
//   inspect-mcp daemon          run the shared daemon (loopback bridge + store + MCP servers)
//   inspect-mcp daemon status   print daemon status as JSON (never the token)
//   inspect-mcp daemon stop     stop the daemon recorded in bridge.json
//   inspect-mcp token           copy the pairing token to the clipboard (never prints it)
//   inspect-mcp replay <file>   inject a recorded capture through the bridge
// See Docs/Architecture-and-Data.md, Docs/MCP-Contract.md and Docs/Decisions.md (D-021).

import { runDaemon, runDaemonStatusCli, runDaemonStopCli } from "./daemon.js";
import { runStdioProxy } from "./proxy.js";
import { runReplayCli } from "./replay.js";
import { runTokenCli } from "./token.js";
import { SERVER_VERSION } from "./tools.js";

function fail(prefix: string, err: unknown): never {
  process.stderr.write(`${prefix}: ${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
}

const argv = process.argv.slice(2);
const first = argv[0];

if (first === "replay") {
  runReplayCli(argv.slice(1)).then(
    (code) => process.exit(code),
    (err) => fail("inspect replay failed", err),
  );
} else if (first === "token") {
  runTokenCli().then(
    (code) => process.exit(code),
    (err) => fail("inspect token failed", err),
  );
} else if (first === "daemon") {
  const sub = argv[1];
  if (sub === "stop") {
    runDaemonStopCli().then(
      (code) => process.exit(code),
      (err) => fail("inspect daemon stop failed", err),
    );
  } else if (sub === "status") {
    runDaemonStatusCli().then(
      (code) => process.exit(code),
      (err) => fail("inspect daemon status failed", err),
    );
  } else if (sub === undefined || sub === "run") {
    runDaemon().catch((err) => fail("inspect daemon failed", err));
  } else {
    process.stderr.write(`Unknown daemon subcommand: ${sub}. Use: daemon [status|stop]\n`);
    process.exit(2);
  }
} else if (first === "--version" || first === "-v") {
  process.stdout.write(`${SERVER_VERSION}\n`);
} else {
  runStdioProxy().catch((err) => fail("inspect mcp failed to start", err));
}
