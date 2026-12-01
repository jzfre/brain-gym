import { ExerciseSlug, PromptRole, type Prisma } from "@prisma/client";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { SUPERSEDED_PROMPT_DEFAULTS } from "./prompt-defaults";

const EXERCISE_SEEDS = [
  {
    slug: ExerciseSlug.MEMO_EXTRACTION,
    name: "Memo Extraction",
    description: "Train clear thinking from ambiguous real-world material."
  },
  {
    slug: ExerciseSlug.INCIDENT_RESPONSE,
    name: "Technical Incident Response",
    description: "Train calm, structured thinking under operational pressure."
  },
  {
    slug: ExerciseSlug.LSAT_LOGICAL_REASONING,
    name: "LSAT Logical Reasoning",
    description: "Train precise argument analysis under constrained time."
  }
] as const;

export const PROMPT_SEEDS = [
  { file: "base.md", role: PromptRole.BASE, name: "base", exerciseSlug: null },
  {
    file: "memo_extraction.generator.md",
    role: PromptRole.GENERATOR,
    name: "memo_extraction.generator",
    exerciseSlug: ExerciseSlug.MEMO_EXTRACTION
  },
  {
    file: "memo_extraction.evaluator.md",
    role: PromptRole.EVALUATOR,
    name: "memo_extraction.evaluator",
    exerciseSlug: ExerciseSlug.MEMO_EXTRACTION
  },
  {
    file: "incident_response.generator.md",
    role: PromptRole.GENERATOR,
    name: "incident_response.generator",
    exerciseSlug: ExerciseSlug.INCIDENT_RESPONSE
  },
  {
    file: "incident_response.evaluator.md",
    role: PromptRole.EVALUATOR,
    name: "incident_response.evaluator",
    exerciseSlug: ExerciseSlug.INCIDENT_RESPONSE
  },
  {
    file: "lsat_logical_reasoning.generator.md",
    role: PromptRole.GENERATOR,
    name: "lsat_logical_reasoning.generator",
    exerciseSlug: ExerciseSlug.LSAT_LOGICAL_REASONING
  },
  {
    file: "lsat_logical_reasoning.evaluator.md",
    role: PromptRole.EVALUATOR,
    name: "lsat_logical_reasoning.evaluator",
    exerciseSlug: ExerciseSlug.LSAT_LOGICAL_REASONING
  }
] as const;

export type SeedOptions = {
  userId: string;
  userEmail: string;
  userName: string;
  promptsDir: string;
  /** Replaces the shipped list of earlier default hashes (tests). */
  supersededDefaults?: Record<string, readonly string[]>;
};

export type SeedPromptResult = { name: string; status: "upgraded" | "customized"; version: number };

// Run inside a transaction. Initialization fills missing defaults; it must never
// rewrite a prompt version that past evaluations/problems refer to, reactivate
// intentionally disabled prompts, or replace customized metadata or prompts.
// An active prompt that is still an earlier shipped default is the one
// exception: the changed file is published as a new version (the old version
// keeps its content), so a release that changes a prompt needs no manual step.
export async function ensureSeedData(
  tx: Prisma.TransactionClient,
  options: SeedOptions
): Promise<SeedPromptResult[]> {
  // Read every file before writing anything, including for a partial install.
  const prompts = PROMPT_SEEDS.map((p) => ({
    ...p, content: readFileSync(join(options.promptsDir, p.file), "utf8")
  }));
  // Serialize initialization, including the BASE prompt's nullable unique key.
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(168521, 1)`;
  await tx.user.upsert({
    where: { id: options.userId },
    update: {},
    create: { id: options.userId, email: options.userEmail, displayName: options.userName }
  });
  const slugToId = new Map<ExerciseSlug, string>();
  for (const ex of EXERCISE_SEEDS) {
    const row = await tx.exerciseType.upsert({
      where: { slug: ex.slug }, update: {}, create: ex
    });
    slugToId.set(ex.slug, row.id);
  }
  const results: SeedPromptResult[] = [];
  for (const p of prompts) {
    const exerciseTypeId = p.exerciseSlug ? slugToId.get(p.exerciseSlug)! : null;
    // Any existing version means the operator owns this prompt family. Do not
    // resurrect v1 when a newer version exists or the family was disabled.
    const versions = await tx.promptVersion.findMany({
      where: { role: p.role, exerciseTypeId },
      orderBy: { version: "desc" }
    });
    if (!versions.length) {
      await tx.promptVersion.create({ data: {
        role: p.role, exerciseTypeId, name: p.name, content: p.content,
        version: 1, active: true
      } });
      continue;
    }
    const active = versions.filter((version) => version.active);
    if (active.length !== 1 || active[0].content === p.content) continue;
    const hash = createHash("sha256").update(active[0].content).digest("hex");
    if ((options.supersededDefaults ?? SUPERSEDED_PROMPT_DEFAULTS)[p.name]?.includes(hash)) {
      const created = await activateNewVersion(tx, p, exerciseTypeId, versions[0].version + 1);
      results.push({ name: p.name, status: "upgraded", version: created.version });
    } else {
      results.push({ name: p.name, status: "customized", version: active[0].version });
    }
  }
  return results;
}

async function activateNewVersion(
  tx: Prisma.TransactionClient,
  p: { role: PromptRole; name: string; content: string },
  exerciseTypeId: string | null,
  version: number
) {
  await tx.promptVersion.updateMany({
    where: { role: p.role, exerciseTypeId, active: true },
    data: { active: false }
  });
  return tx.promptVersion.create({
    data: { role: p.role, exerciseTypeId, name: p.name, content: p.content, version, active: true }
  });
}

export type PromptPublishResult = {
  name: string;
  status: "published" | "changed" | "current" | "inactive" | "missing";
  version?: number;
};

// Publishing a changed prompt file is an explicit operator action, never a side
// effect of startup. Old versions keep their content, because past problems and
// evaluations refer to them; a new version is added and becomes the active one.
// With apply=false nothing is written and changed families are only reported.
export async function publishPromptFiles(
  tx: Prisma.TransactionClient,
  options: { promptsDir: string; names: readonly string[]; apply: boolean }
): Promise<PromptPublishResult[]> {
  const unknown = options.names.filter((name) => !PROMPT_SEEDS.some((p) => p.name === name));
  if (unknown.length) throw new Error(`Unknown prompt name(s): ${unknown.join(", ")}`);
  const prompts = PROMPT_SEEDS.filter((p) => options.names.includes(p.name)).map((p) => ({
    ...p,
    content: readFileSync(join(options.promptsDir, p.file), "utf8")
  }));
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(168521, 1)`;
  const results: PromptPublishResult[] = [];
  for (const p of prompts) {
    const exerciseTypeId = p.exerciseSlug
      ? ((await tx.exerciseType.findUnique({ where: { slug: p.exerciseSlug } }))?.id ?? null)
      : null;
    const versions =
      p.exerciseSlug && !exerciseTypeId
        ? []
        : await tx.promptVersion.findMany({
            where: { role: p.role, exerciseTypeId },
            orderBy: { version: "desc" }
          });
    const active = versions.find((version) => version.active);
    if (!versions.length) results.push({ name: p.name, status: "missing" });
    // A family with no active version was disabled on purpose; leave it alone.
    else if (!active) results.push({ name: p.name, status: "inactive" });
    else if (active.content === p.content)
      results.push({ name: p.name, status: "current", version: active.version });
    else if (!options.apply)
      results.push({ name: p.name, status: "changed", version: active.version });
    else {
      const created = await activateNewVersion(tx, p, exerciseTypeId, versions[0].version + 1);
      results.push({ name: p.name, status: "published", version: created.version });
    }
  }
  return results;
}
