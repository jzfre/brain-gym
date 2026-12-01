import { PrismaClient } from "@prisma/client";
import { join } from "node:path";
import { PROMPT_SEEDS, publishPromptFiles } from "./seed-data";

// Publishes changed files from prompts/ as new active prompt versions.
//   tsx prisma/publish-prompts.ts                 report which prompts differ
//   tsx prisma/publish-prompts.ts <name> [...]    publish the named prompts
//   tsx prisma/publish-prompts.ts --all           publish every changed prompt
// Restart the app afterwards: active prompts are cached in process.

// Host convenience; containers receive their environment from Compose.
try {
  const { config } = await import("dotenv");
  config({ path: ".env" });
} catch {}

const args = process.argv.slice(2);
const all = args.includes("--all");
const requested = args.filter((arg) => arg !== "--all");
const apply = all || requested.length > 0;
const names = all || !requested.length ? PROMPT_SEEDS.map((p) => p.name) : requested;

const prisma = new PrismaClient();
try {
  const results = await prisma.$transaction(
    (tx) => publishPromptFiles(tx, { promptsDir: join(process.cwd(), "prompts"), names, apply }),
    { timeout: 30_000 }
  );
  const describe = {
    published: (version?: number) => `published as version ${version}; older versions deactivated`,
    changed: (version?: number) => `file differs from active version ${version} (not published)`,
    current: (version?: number) => `active version ${version} already matches the file`,
    inactive: () => "skipped: every version is inactive, so the prompt was disabled on purpose",
    missing: () => "skipped: no version exists yet; run the seed first"
  };
  for (const result of results) {
    console.log(`${result.name}: ${describe[result.status](result.version)}`);
  }
  if (results.some((result) => result.status === "published")) {
    console.log("Restart the app so running processes load the new prompt versions.");
  } else if (!apply && results.some((result) => result.status === "changed")) {
    console.log("Nothing was written. Pass prompt names or --all to publish.");
  }
} catch (error) {
  console.error(error);
  process.exitCode = 1;
} finally {
  await prisma.$disconnect();
}
