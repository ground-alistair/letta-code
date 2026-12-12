import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { backgroundProcesses } from "@/tools/impl/process_manager";
import {
  executeTool,
  prepareToolExecutionContextForSpecificTools,
  releaseToolExecutionContext,
} from "@/tools/manager";
import {
  captureSecretRedactions,
  createSecretStreamScrubber,
  scrubOutgoingMessageContent,
  scrubSecretsFromString,
} from "@/tools/secret-substitution";
import { createTempRuntimeScriptCommand } from "./runtime-script";

const TOKEN = "xoxb-session-redaction-test-0123456789abcdef";
const PLACEHOLDER = "LETTA_SLACK_BOT_TOKEN=<REDACTED>";

describe("session Slack credential redaction", () => {
  let originalToken: string | undefined;

  beforeEach(() => {
    originalToken = process.env.LETTA_SLACK_BOT_TOKEN;
    process.env.LETTA_SLACK_BOT_TOKEN = TOKEN;
  });

  afterEach(() => {
    if (originalToken === undefined) delete process.env.LETTA_SLACK_BOT_TOKEN;
    else process.env.LETTA_SLACK_BOT_TOKEN = originalToken;
  });

  test("scrubs unreferenced session credentials from tool and outgoing message text", () => {
    expect(scrubSecretsFromString(`before ${TOKEN} after`, {})).toBe(
      `before ${PLACEHOLDER} after`,
    );
    expect(scrubOutgoingMessageContent(`pasted ${TOKEN}`)).toBe(
      `pasted ${PLACEHOLDER}`,
    );
  });

  test("retains captured redactions after the environment token is removed", () => {
    const redactions = captureSecretRedactions();
    delete process.env.LETTA_SLACK_BOT_TOKEN;
    expect(scrubSecretsFromString(TOKEN, redactions)).toBe(PLACEHOLDER);
    expect(scrubSecretsFromString("ordinary diagnostics", {})).toBe(
      "ordinary diagnostics",
    );
  });

  test("redacts every stream split without losing surrounding diagnostics", () => {
    const text = `failure:\n  ${TOKEN}\nnext step`;
    for (let split = 0; split <= text.length; split++) {
      const scrubber = createSecretStreamScrubber();
      const output =
        scrubber.push(text.slice(0, split)) +
        scrubber.push(text.slice(split)) +
        scrubber.flush();
      expect(output).toBe(`failure:\n  ${PLACEHOLDER}\nnext step`);
    }
  });

  for (const tool of ["Bash", "exec_command"]) {
    test(`${tool} scrubs live saved logs before process completion`, async () => {
      const directory = mkdtempSync(join(tmpdir(), "letta-slack-redaction-"));
      const releasePath = join(directory, "release");
      const runtime = createTempRuntimeScriptCommand(`
const fs = require("node:fs");
const token = process.env.LETTA_SLACK_BOT_TOKEN;
if (!token) process.exit(2);
process.stdout.write("before " + token.slice(0, 9));
setTimeout(() => {
  process.stdout.write(token.slice(9) + " after\\n" + "x".repeat(50000) + "\\nREADY\\n");
  process.stderr.write("diagnostic " + token + "\\nREADY\\n");
}, 25);
const deadline = setTimeout(() => process.exit(3), 10000);
const timer = setInterval(() => {
  if (!fs.existsSync(${JSON.stringify(releasePath)})) return;
  clearInterval(timer);
  clearTimeout(deadline);
}, 10);
`);
      const prepared = await prepareToolExecutionContextForSpecificTools(
        [tool],
        { workingDirectory: directory },
      );
      const previousIds = new Set(backgroundProcesses.keys());
      const chunks: string[] = [];
      try {
        const result = await executeTool(
          tool,
          tool === "Bash"
            ? {
                command: runtime.command,
                run_in_background: true,
                timeout: 15000,
              }
            : { cmd: runtime.command, yield_time_ms: 250, login: false },
          {
            toolContextId: prepared.contextId,
            onOutput: (chunk) => chunks.push(chunk),
          },
        );
        expect(result.status).toBe("success");
        expect(JSON.stringify(result.toolReturn).includes(TOKEN)).toBe(false);
        const running = [...backgroundProcesses.entries()].find(
          ([id]) => !previousIds.has(id),
        )?.[1];
        if (!running?.outputFile) throw new Error("Missing saved output log");
        let saved = "";
        for (let attempt = 0; attempt < 200; attempt++) {
          saved = readFileSync(running.outputFile, "utf8");
          if (saved.includes("READY") && saved.includes("diagnostic ")) break;
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
        expect(running.status).toBe("running");
        expect(saved).toContain("READY");
        expect(saved.includes(`before ${PLACEHOLDER} after`)).toBe(true);
        expect(saved.includes(`diagnostic ${PLACEHOLDER}`)).toBe(true);
        expect(saved.includes(TOKEN)).toBe(false);
        expect(chunks.join("").includes(TOKEN)).toBe(false);
        writeFileSync(releasePath, "go");
        await running.completion;
      } finally {
        writeFileSync(releasePath, "go");
        for (const [id, running] of backgroundProcesses) {
          if (previousIds.has(id)) continue;
          if (running.status === "running") running.process.kill("SIGTERM");
          await running.completion?.catch(() => undefined);
          if (running.cleanupTimer) clearTimeout(running.cleanupTimer);
          if (running.outputFile) rmSync(running.outputFile, { force: true });
          backgroundProcesses.delete(id);
        }
        releaseToolExecutionContext(prepared.contextId);
        runtime.cleanup();
        rmSync(directory, { recursive: true, force: true });
      }
    }, 15000);
  }
});
