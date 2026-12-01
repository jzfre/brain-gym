import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import type { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db/client";
import { ensureSeedData, publishPromptFiles } from "@/prisma/seed-data";

const rollback = new Error("rollback test fixture");
async function isolated(check: (tx: Prisma.TransactionClient) => Promise<void>) {
  try {
    await prisma.$transaction(async (tx) => {
      await check(tx);
      throw rollback;
    }, { timeout: 15_000 });
  } catch (error) {
    if (error !== rollback) throw error;
  }
}
const options = () => {
  const id = randomUUID();
  return { userId: id, userEmail: `${id}@example.test`, userName: "Seed test", promptsDir: join(process.cwd(), "prompts") };
};

afterAll(() => prisma.$disconnect());

describe("transactional startup initialization", () => {
  it("repairs missing base prompts even when exercise types already exist", async () => isolated(async (tx) => {
    expect(await tx.exerciseType.count()).toBeGreaterThan(0);
    await tx.promptVersion.deleteMany({ where: { role: "BASE" } });
    const opts = options();
    await ensureSeedData(tx, opts);
    expect(await tx.promptVersion.count({ where: { role: "BASE", active: true } })).toBe(1);
    expect(await tx.user.findUnique({ where: { id: opts.userId } })).not.toBeNull();
  }));

  it("preserves customized, inactive and newer prompt versions and user metadata", async () => isolated(async (tx) => {
    const opts = options();
    await tx.user.create({ data: { id: opts.userId, email: opts.userEmail, displayName: "Custom name" } });
    const base = await tx.promptVersion.findFirstOrThrow({ where: { role: "BASE" } });
    await tx.promptVersion.update({ where: { id: base.id }, data: {
      content: "Custom prompt used by historical runs", version: 7, active: false
    } });
    const exercise = await tx.exerciseType.findUniqueOrThrow({ where: { slug: "MEMO_EXTRACTION" } });
    await tx.exerciseType.update({ where: { id: exercise.id }, data: { name: "Custom exercise", active: false } });
    await ensureSeedData(tx, opts);
    await ensureSeedData(tx, opts);
    const saved = await tx.promptVersion.findUniqueOrThrow({ where: { id: base.id } });
    expect(saved).toMatchObject({ content: "Custom prompt used by historical runs", version: 7, active: false });
    expect(await tx.promptVersion.count({ where: { role: "BASE" } })).toBe(1);
    expect(await tx.user.findUnique({ where: { id: opts.userId } })).toMatchObject({ displayName: "Custom name" });
    expect(await tx.exerciseType.findUnique({ where: { id: exercise.id } })).toMatchObject({ name: "Custom exercise", active: false });
  }));

  it("upgrades an unmodified earlier default prompt at startup but never an edited one", async () => isolated(async (tx) => {
    const exercise = await tx.exerciseType.findUniqueOrThrow({ where: { slug: "LSAT_LOGICAL_REASONING" } });
    const family = { role: "GENERATOR" as const, exerciseTypeId: exercise.id };
    const name = "lsat_logical_reasoning.generator";
    const before = await tx.promptVersion.findFirstOrThrow({ where: { ...family, active: true } });
    const highest = (await tx.promptVersion.findFirstOrThrow({ where: family, orderBy: { version: "desc" } })).version;
    // The content an earlier release shipped, as an old installation stores it.
    const previous = "Earlier shipped LSAT generator prompt";
    const supersededDefaults = { [name]: [createHash("sha256").update(previous).digest("hex")] };
    await tx.promptVersion.update({ where: { id: before.id }, data: { content: previous } });
    expect(await ensureSeedData(tx, { ...options(), supersededDefaults })).toEqual([{ name, status: "upgraded", version: highest + 1 }]);
    const active = await tx.promptVersion.findMany({ where: { ...family, active: true } });
    expect(active).toHaveLength(1);
    expect(active[0]).toMatchObject({ version: highest + 1, content: readFileSync(join(process.cwd(), "prompts", `${name}.md`), "utf8") });
    expect(await tx.promptVersion.findUniqueOrThrow({ where: { id: before.id } })).toMatchObject({ content: previous, active: false });
    expect(await ensureSeedData(tx, options())).toEqual([]);
    await tx.promptVersion.update({ where: { id: active[0].id }, data: { content: "Edited by the operator" } });
    expect(await ensureSeedData(tx, { ...options(), supersededDefaults })).toEqual([{ name, status: "customized", version: highest + 1 }]);
    expect(await tx.promptVersion.count({ where: family })).toBe(await tx.promptVersion.count({ where: { ...family, version: { lte: highest + 1 } } }));
  }));

  it("publishes a changed prompt file as a new active version and keeps the old content", async () => isolated(async (tx) => {
    const promptsDir = join(process.cwd(), "prompts");
    const name = "lsat_logical_reasoning.generator";
    const exercise = await tx.exerciseType.findUniqueOrThrow({ where: { slug: "LSAT_LOGICAL_REASONING" } });
    const family = { role: "GENERATOR" as const, exerciseTypeId: exercise.id };
    const before = await tx.promptVersion.findFirstOrThrow({ where: { ...family, active: true }, orderBy: { version: "desc" } });
    await tx.promptVersion.update({ where: { id: before.id }, data: { content: "Older prompt used by saved problems" } });
    // Without apply the difference is reported and nothing is written.
    expect(await publishPromptFiles(tx, { promptsDir, names: [name], apply: false }))
      .toEqual([{ name, status: "changed", version: before.version }]);
    expect(await tx.promptVersion.count({ where: family })).toBe(await tx.promptVersion.count({ where: { ...family, version: { lte: before.version } } }));
    const highest = (await tx.promptVersion.findFirstOrThrow({ where: family, orderBy: { version: "desc" } })).version;
    expect(await publishPromptFiles(tx, { promptsDir, names: [name], apply: true }))
      .toEqual([{ name, status: "published", version: highest + 1 }]);
    const active = await tx.promptVersion.findMany({ where: { ...family, active: true } });
    expect(active).toHaveLength(1);
    expect(active[0].version).toBe(highest + 1);
    expect(active[0].content).toContain("LSAT");
    expect(await tx.promptVersion.findUniqueOrThrow({ where: { id: before.id } }))
      .toMatchObject({ content: "Older prompt used by saved problems", active: false });
    // Publishing again is a no-op, and a deliberately disabled family stays off.
    expect(await publishPromptFiles(tx, { promptsDir, names: [name], apply: true }))
      .toEqual([{ name, status: "current", version: highest + 1 }]);
    await tx.promptVersion.updateMany({ where: family, data: { active: false } });
    expect(await publishPromptFiles(tx, { promptsDir, names: [name], apply: true }))
      .toEqual([{ name, status: "inactive" }]);
    await expect(publishPromptFiles(tx, { promptsDir, names: ["nope"], apply: true })).rejects.toThrow(/Unknown prompt/);
  }));

  it("rolls back initialization if any later operation fails", async () => {
    const opts = options();
    await expect(prisma.$transaction(async (tx) => {
      await ensureSeedData(tx, opts);
      throw new Error("simulated startup failure");
    })).rejects.toThrow("simulated startup failure");
    expect(await prisma.user.findUnique({ where: { id: opts.userId } })).toBeNull();
  });
});
