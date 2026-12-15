import { randomUUID } from "node:crypto";
import { type DpdpConfig, erasedValue } from "./config.js";
import type { DataAccess } from "./data-access.js";
import { type Duration, durationMs, maxDuration } from "./duration.js";
import type { ErasurePlan } from "./erasure.js";
import { type FileAccess, personFolder } from "./files.js";
import type { ErasureTask, TaskStore } from "./records.js";

/** What a processor hook is told. */
export interface ProcessorHookInput {
  subjectId: string;
  /** Purposes that ended. */
  purposes: string[];
  /** `"withdrawal"`, `"objection"`, `"account-deletion"`, `"erasure-request"` or `"inactivity"`. */
  reason: string;
}

/**
 * How to reach a third party you shared data with. A hook should call their API (or open a ticket).
 * Without a hook the task becomes `manual`, for a person to handle and mark done.
 */
export interface ProcessorHooks {
  /** Stop using the person's data for the ended purposes (Section 6(6)). */
  stop?: (input: ProcessorHookInput) => Promise<void> | void;
  /** Erase the person's data (Section 8(7)(b)). */
  erase?: (input: ProcessorHookInput) => Promise<void> | void;
}

export interface RunReport {
  done: ErasureTask[];
  failed: ErasureTask[];
  manual: ErasureTask[];
  /** Tasks cancelled instead of run: the person has come back or consented again. Only when there were any. */
  cancelled?: ErasureTask[];
}

export interface TaskOptions {
  /**
   * When the data was last processed, if earlier than now: `minimumRetention` counts from here
   * instead of from now. Inactivity erasure passes the person's last activity.
   */
  minimumFrom?: string;
}

export const MAX_ATTEMPTS = 5;
/** A `running` task claimed longer ago than this is assumed abandoned and picked up again. */
export const STALE_AFTER_MS = 15 * 60 * 1000;

const addMs = (iso: string, ms: number) => new Date(Date.parse(iso) + ms).toISOString();

/**
 * Turn an erasure plan into dated tasks. Nothing is erased before the person's data has been kept
 * for `config.minimumRetention` (Rule 8(3)), and legal holds wait for their own period. Those
 * periods count from now, the time the plan is scheduled, which is never earlier than the last
 * processing, so data is kept at least as long as the law requires.
 */
export function tasksFromPlan(config: DpdpConfig<string>, plan: ErasurePlan, now: string, options: TaskOptions = {}): ErasureTask[] {
  const minimum: Duration = config.minimumRetention ?? "0d";
  const base = { subjectId: plan.subjectId, reason: plan.reason, createdAt: now, status: "pending" as const, attempts: 0 };
  const from = options.minimumFrom !== undefined && Date.parse(options.minimumFrom) < Date.parse(now) ? options.minimumFrom : now;
  const due = (wait: Duration) => new Date(Math.max(Date.parse(now) + durationMs(wait), Date.parse(from) + durationMs(minimum))).toISOString();
  const tasks: ErasureTask[] = [];

  for (const table of plan.tables) {
    if (table.action === "keep") continue;
    if (table.action === "hold" && table.hold) {
      const fields = table.fields.filter((f) => f.action === "hold").map((f) => f.field);
      tasks.push({
        ...base,
        id: randomUUID(),
        kind: table.hold.then === "delete" ? "delete-rows" : "erase-fields",
        table: table.key,
        ...(table.hold.then === "delete" ? {} : { fields }),
        dueAt: due(table.hold.keep),
      });
      continue;
    }
    const erasable = table.fields.filter((f) => f.action === "erase");
    const wait = erasable.reduce<Duration>((d, f) => (f.after ? maxDuration(d, f.after) : d), "0d");
    tasks.push({
      ...base,
      id: randomUUID(),
      kind: table.action === "delete-rows" ? "delete-rows" : "erase-fields",
      table: table.key,
      ...(table.action === "delete-rows" ? {} : { fields: erasable.map((f) => f.field) }),
      // Objection tasks record the purposes they serve, so lifting the objection can cancel them.
      ...(plan.reason === "objection" ? { purposes: [...plan.ended] } : {}),
      dueAt: due(wait),
    });
  }

  for (const files of plan.files ?? []) {
    if (files.action === "keep") continue;
    tasks.push({
      ...base,
      id: randomUUID(),
      kind: "delete-files",
      table: files.key,
      ...(plan.reason === "objection" && files.action !== "hold" ? { purposes: [...plan.ended] } : {}),
      dueAt: due(files.hold?.keep ?? files.after ?? "0d"),
    });
  }

  for (const processor of plan.processors) {
    tasks.push({ ...base, id: randomUUID(), kind: "processor-stop", processor: processor.name, purposes: processor.ended, dueAt: now });
    if (processor.action === "erase") {
      tasks.push({
        ...base,
        id: randomUUID(),
        kind: "processor-erase",
        processor: processor.name,
        purposes: processor.ended,
        dueAt: due("0d"),
      });
    }
  }
  return tasks;
}

/**
 * What is left to do of a task scheduled by a withdrawal or an objection, now that the `remaining`
 * purposes apply to the person. Erasure is often due a year later (Rule 8(3)), and by then they may
 * have consented again: data a remaining purpose needs must stay. Returns the task itself when it
 * stands, a smaller one when only part of it does, or undefined when nothing is left.
 */
export function stillDue(config: DpdpConfig<string>, task: ErasureTask, remaining: ReadonlySet<string>): ErasureTask | undefined {
  if (task.reason !== "withdrawal" && task.reason !== "objection") return task;
  const applies = (p: string) => remaining.has(p);

  if (task.kind === "processor-stop" || task.kind === "processor-erase") {
    const ended = (task.purposes ?? []).filter((p) => !applies(p));
    if (ended.length === 0) return undefined;
    // The processor holds the data for a purpose that applies: it was told to stop the others, not to erase.
    if (task.kind === "processor-erase" && config.processors?.[task.processor ?? ""]?.purposes.some(applies)) return undefined;
    return ended.length === task.purposes?.length ? task : { ...task, purposes: ended };
  }

  if (task.kind === "delete-files") return config.files?.[task.table ?? ""]?.purposes.some(applies) ? undefined : task;

  const def = config.data[task.table ?? ""];
  if (!def) return task; // running it reports that the table left the data map
  const planned = task.kind === "delete-rows" ? Object.keys(def.fields) : (task.fields ?? []);
  const fields = planned.filter((f) => !def.fields[f]?.purposes.some(applies));
  if (fields.length === planned.length) return task;
  if (fields.length === 0) return undefined;
  // Part of the row is needed again, so the row stays and only the other fields go.
  return { ...task, kind: "erase-fields", fields };
}

/** The note on a task cancelled because its data is needed again. */
export const NEEDED_AGAIN = "The purpose applies again";

export interface RunInput {
  config: DpdpConfig<string>;
  store: TaskStore;
  data: DataAccess | undefined;
  files: FileAccess | undefined;
  processors: Record<string, ProcessorHooks>;
  now: string;
  limit: number;
  /** A reason not to run this task, which then becomes `cancelled` with it as the note. */
  veto?: (task: ErasureTask) => Promise<string | undefined>;
  /** The purposes that apply to a person now, to check withdrawal and objection tasks against. */
  remaining: (subjectId: string) => Promise<ReadonlySet<string>>;
}

const errorText = (err: unknown) => (err instanceof Error ? err.message : String(err));

async function carryOut(task: ErasureTask, input: RunInput): Promise<{ affected?: number; manual?: boolean }> {
  if (task.kind === "processor-stop" || task.kind === "processor-erase") {
    const hook = input.processors[task.processor ?? ""]?.[task.kind === "processor-stop" ? "stop" : "erase"];
    if (!hook) return { manual: true };
    await hook({ subjectId: task.subjectId, purposes: task.purposes ?? [], reason: task.reason });
    return {};
  }
  if (task.kind === "delete-files") {
    const files = input.config.files?.[task.table ?? ""];
    if (!files) throw new Error(`"${task.table}" is no longer in config.files`);
    if (!input.files) throw new Error("No file access configured: pass `files` to createDpdp, e.g. supabaseFiles(client), to delete files");
    return { affected: await input.files.deleteFolder(files.bucket, personFolder(files, task.table ?? "", task.subjectId)) };
  }
  const def = input.config.data[task.table ?? ""];
  if (!def) throw new Error(`Table "${task.table}" is no longer in the data map`);
  if (!input.data) throw new Error("No data access configured: pass `data` to createDpdp to erase from your tables");
  if (task.kind === "delete-rows") {
    return { affected: await input.data.deleteRows(def.table, def.subject, task.subjectId) };
  }
  const fields = task.fields ?? [];
  const values = Object.fromEntries(
    fields.map((field) => [field, erasedValue(def.fields[field]?.erase, { subjectId: task.subjectId, table: task.table ?? "", field })]),
  );
  return { affected: await input.data.eraseFields(def.table, def.subject, task.subjectId, fields, values) };
}

/** Carry out every due task once. Safe to run from several processes at the same time. */
export async function runDueTasks(input: RunInput): Promise<RunReport> {
  const when = { now: input.now, staleBefore: addMs(input.now, -STALE_AFTER_MS), maxAttempts: MAX_ATTEMPTS };
  const report: RunReport = { done: [], failed: [], manual: [] };
  for (const listed of await input.store.dueTasks({ ...when, limit: input.limit })) {
    if (!(await input.store.claimTask({ id: listed.id, ...when }))) continue;
    const attempts = listed.attempts + 1;
    let task = listed;
    try {
      let veto = await input.veto?.(task);
      if (veto === undefined && (task.reason === "withdrawal" || task.reason === "objection")) {
        const left = stillDue(input.config, task, await input.remaining(task.subjectId));
        if (left) task = left;
        else veto = NEEDED_AGAIN;
      }
      if (veto !== undefined) {
        const { claimedAt: _, ...rest } = task;
        const cancelled: ErasureTask = { ...rest, status: "cancelled", note: veto };
        await input.store.updateTask(cancelled);
        (report.cancelled ??= []).push(cancelled);
        continue;
      }
      const result = await carryOut(task, input);
      const { lastError: _, claimedAt: __, ...rest } = task;
      const finished: ErasureTask = result.manual
        ? { ...rest, status: "manual", attempts }
        : {
            ...rest,
            status: "done",
            attempts,
            doneAt: input.now,
            ...(result.affected !== undefined ? { affected: result.affected } : {}),
          };
      await input.store.updateTask(finished);
      (result.manual ? report.manual : report.done).push(finished);
    } catch (err) {
      const { claimedAt: _, ...rest } = task;
      const failed: ErasureTask = { ...rest, status: "failed", attempts, lastError: errorText(err) };
      await input.store.updateTask(failed);
      report.failed.push(failed);
    }
  }
  return report;
}
