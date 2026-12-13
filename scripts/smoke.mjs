import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const cwd = mkdtempSync(join(tmpdir(), "legacy-smoke-"));
try {
  const cli = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
  const { version } = JSON.parse(
    readFileSync(new URL("../package.json", import.meta.url), "utf8"),
  );
  const clean = Object.fromEntries(
    Object.entries(process.env).filter(([k]) => !/^HARNESS_/i.test(k)),
  );
  const result = spawnSync(process.execPath, [cli, "--plain", "hello"], {
    cwd,
    input: "",
    timeout: 10000,
    encoding: "utf8",
    env: {
      ...clean,
      HARNESS_CONFIG: join(cwd, "config.json"),
      HARNESS_PROVIDER: "mock",
      HARNESS_MOCK_SCRIPT: JSON.stringify([
        { content: "legacy-smoke-ok", tool_calls: [] },
      ]),
    },
  });
  assert.equal(result.status, 0, result.stderr);
  assert.ok(result.stdout.includes(`Legacy v${version}`));
  assert.match(result.stdout, /legacy-smoke-ok/);
  console.log(`Light Harness Legacy ${version} smoke OK`);
} finally {
  rmSync(cwd, { recursive: true, force: true });
}
