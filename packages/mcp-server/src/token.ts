// `inspect-mcp token`: put the pairing token on the clipboard without ever printing it (D-030).

import { spawnSync } from "node:child_process";
import { readBridgeConfig } from "./bridge.js";
import { ensureDaemon } from "./proxy.js";

/** Clipboard programs to try, in order. Each reads the text from stdin, so the token never appears in a process list. */
export function clipboardCommands(platform: NodeJS.Platform): string[][] {
  if (platform === "darwin") return [["pbcopy"]];
  if (platform === "win32") return [["clip"]];
  return [["wl-copy"], ["xclip", "-selection", "clipboard"], ["xsel", "--clipboard", "--input"]];
}

export function copyToClipboard(text: string, commands = clipboardCommands(process.platform)): boolean {
  return commands.some(([command, ...args]) => {
    if (!command) return false;
    const result = spawnSync(command, args, { input: text, stdio: ["pipe", "ignore", "ignore"], timeout: 5000 });
    return !result.error && result.status === 0;
  });
}

/** Starts Inspect if it is not running (which creates the token on first use), then copies the token. */
export async function runTokenCli(): Promise<number> {
  const { ws } = await ensureDaemon();
  ws.close(1000, "token command done");
  const config = readBridgeConfig();
  if (!config) {
    process.stderr.write("Inspect started but its token could not be read from ~/.inspect/bridge.json\n");
    return 1;
  }
  if (!copyToClipboard(config.token)) {
    process.stderr.write('Could not reach the clipboard. Open ~/.inspect/bridge.json and copy the "token" value yourself.\n');
    return 1;
  }
  process.stdout.write("Token copied. Click the Inspect icon in your browser, paste it and press Connect.\n");
  return 0;
}
