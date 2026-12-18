#!/usr/bin/env tsx
// A folder's course is built from its graph, and the graph changes whenever a
// lecture is added, moved or deleted. Creating (or reusing) the course, its
// first lesson job, every rebuild and every sync are decided under the
// folder's graph lock, and courses are locked before their lessons: no course
// is left on a graph that is gone, no creator is handed a course another one
// removes, no queued first lesson is left on concepts that left the graph,
// and no lock order can deadlock against a course deletion.
import { sql as sqlTag } from "drizzle-orm";
import { finish, ok, resetTestDb, seedUser, setupTestDb, skipWithoutTestDb, teardownTestDb } from "./helpers/test-db";

const NAME = "folder-course-graph-race.db";

async function main() {
  if (skipWithoutTestDb(NAME)) return;
  process.env.PRIMORIA_DISABLE_OUTLINE_ENRICHMENT = "1";
  const sql = await setupTestDb();
  const lectureKg = await import("../src/lib/materials/lecture-kg-jobs");
  const { processLectureKgJob } = await import("../src/lib/materials/lecture-kg-processor");
  const folderCourse = await import("../src/lib/materials/folder-course");
  const { folderGraphId } = await import("../src/lib/materials/folder-graph");
  const { rebuildFolderGraph } = await import("../src/lib/materials/folder-graph-store");
  const { enqueueLessonGenerationJob } = await import("../src/lib/courses/lesson-generation-jobs");
  const { loadLessonGenerationContext } = await import("../src/lib/courses/lesson-generation-context");
  const { getDb } = await import("../src/lib/db/client");

  type LectureTopics = { name: string; concepts: { name: string; sources: string[]; sameAs?: string }[] }[];
  const addLecture = async (owner: string, folder: string, id: string, position: number, subject: string, topics?: LectureTopics) => {
    await sql`insert into learning_materials (id, owner_id, title, file_name, mime_type, byte_length, content_sha256, char_count, chunk_count, folder_id, role, position, order_source)
              values (${id}, ${owner}, ${id}, ${`${id}.md`}, 'text/markdown', 60, ${`sha_${id}`}, 60, 1, ${folder}, 'lecture', ${position}, 'filename')`;
    await sql`insert into learning_material_chunks (material_id, ordinal, owner_id, text, char_count)
              values (${id}, 0, ${owner}, ${`${subject} explained with examples.`}, 40)`;
    await lectureKg.enqueueLectureKgJob(getDb(), { ownerId: owner, materialId: id, folderId: folder });
    const lectureClaim = await lectureKg.claimNextLectureKgJob({ workerId: `w_${id}` });
    await processLectureKgJob(lectureClaim!, {
      invokeGraph: async () => JSON.stringify({
        title: subject,
        subject: "Physics",
        topics: topics ?? ["Basics", "Laws", "Uses"].map((name) => ({
          name: `${subject} ${name}`,
          concepts: ["Idea", "Rule", "Case"].map((concept) => ({ name: `${subject} ${name} ${concept}`, sources: ["S1"] })),
        })),
      }),
      invokeOrder: async () => "0",
    });
  };
  const subjectFolder = async (owner: string, folder: string, lectures: [id: string, subject: string][]) => {
    await seedUser(sql, owner);
    await sql`insert into material_folders (id, owner_id, name, kind, created_at, updated_at)
              values (${folder}, ${owner}, ${folder}, 'subject', now(), now())`;
    for (const [index, [id, subject]] of lectures.entries()) await addLecture(owner, folder, id, index + 1, subject);
  };
  const waitFor = async (what: string, check: () => Promise<boolean>) => {
    for (let tries = 0; tries < 200; tries += 1) {
      if (await check()) return;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    throw new Error(`timed out waiting for ${what}`);
  };
  const waiting = async () => {
    const [row] = await sql`select count(*)::int as n from pg_locks where not granted`;
    return row.n as number;
  };
  /** A transaction that holds `lock` until released. */
  const hold = (lock: (tx: Parameters<Parameters<ReturnType<typeof getDb>["transaction"]>[0]>[0]) => Promise<unknown>) => {
    let release = () => {};
    let taken = () => {};
    const released = new Promise<void>((resolve) => { release = resolve; });
    const lockTaken = new Promise<void>((resolve) => { taken = resolve; });
    const done = getDb().transaction(async (tx) => {
      await lock(tx);
      taken();
      await released;
    });
    return { taken: lockTaken, release: async () => { release(); await done; } };
  };
  const settle = <T>(promise: Promise<T>) => promise.then((value) => ({ value, error: null as unknown }), (error: unknown) => ({ value: null as T | null, error }));
  const isNoGraph = (error: unknown) => error instanceof folderCourse.FolderCourseError && error.code === "no_graph";
  // A planned lesson of a course on a graph the old runtime kept: it is not
  // queued, a job queued before the upgrade cannot load its context, and a
  // next-lesson recommendation for it would be retired (courseGraphTeachable).
  const refusesPlannedLesson = async (owner: string, courseId: string, generatedId: string, how: string) => {
    const { courseGraphTeachable } = await import("../src/lib/materials/folder-graph-teachable");
    const { CourseResourceNotFoundError } = await import("../src/lib/courses/errors");
    const { ContextError } = await import("../src/lib/ai/course-generation/generation-errors");
    const [planned] = await sql`select id from lessons where course_id = ${courseId} and id <> ${generatedId} and status = 'planned' order by sort_key limit 1`;
    ok(Boolean(planned), `a planned lesson survived (${how})`);
    ok(!(await courseGraphTeachable(getDb(), { courseId, ownerId: owner })), `the course's graph is not teachable (${how})`);
    const enqueued = await settle(enqueueLessonGenerationJob({ ownerId: owner, courseId, lessonId: planned.id }));
    ok(enqueued.error instanceof CourseResourceNotFoundError, `the planned lesson is not queued (${how}: ${String(enqueued.error)})`);
    ok((await countOf(sql`select count(*)::int as n from lesson_generation_jobs where lesson_id = ${planned.id}`)) === 0, `no job was created (${how})`);
    const context = await settle(loadLessonGenerationContext({ ownerId: owner, courseId, lessonId: planned.id }));
    ok(context.error instanceof ContextError, `its generation context does not load (${how}: ${String(context.error)})`);
    const generated = await settle(enqueueLessonGenerationJob({ ownerId: owner, courseId, lessonId: generatedId }));
    ok(generated.value?.kind === "already_generated", `the generated lesson still reads as generated (${how})`);
  };
  const countOf = async (query: Promise<{ n: number }[]>) => (await query)[0].n;
  /** A learning-progress job for a completed lesson, queued and claimed with
   * its quiz answers recorded; the returned run processes it. */
  const progressJob = async (owner: string, courseId: string, lessonId: string, answers: { conceptId: string; correct: boolean }[] = []) => {
    const progressJobs = await import("../src/lib/courses/learning-progress-jobs");
    const { processLearningProgressJob } = await import("../src/lib/courses/learning-progress-processor");
    const [course] = await sql`select graph_id from courses where id = ${courseId}`;
    for (const [index, answer] of answers.entries()) {
      await sql`insert into learning_events (id, owner_id, type, course_id, lesson_id, graph_id, concept_id, payload)
                values (${`ev_${lessonId}_${index}`}, ${owner}, 'quiz.submit', ${courseId}, ${lessonId}, ${course.graph_id}, ${answer.conceptId}, ${sql.json({ is_correct: answer.correct })})`;
    }
    await sql`delete from learning_progress_jobs`;
    await progressJobs.enqueueLearningProgressJob({ ownerId: owner, courseId, lessonId, graphId: course.graph_id });
    const claim = await progressJobs.claimNextLearningProgressJob({ workerId: `w_${lessonId}` });
    return async () => {
      const result = await settle(processLearningProgressJob(claim!));
      const [row] = await sql`select status, decision from learning_progress_jobs where lesson_id = ${lessonId}`;
      return {
        error: result.error,
        status: row?.status as string | undefined,
        decision: row?.decision as { kind: string; targetLessonId?: string | null } | null,
      };
    };
  };
  const completions = async (owner: string, courseId: string) => ({
    events: await countOf(sql`select count(*)::int as n from learning_events where owner_id = ${owner} and type = 'course.completed' and course_id = ${courseId}`),
    achievements: await countOf(sql`select count(*)::int as n from achievement_unlocks where owner_id = ${owner} and code = 'questline_complete' and source_id = ${courseId}`),
  });

  try {
    await resetTestDb(sql);

    // 1. The graph is removed while two creators wait for the folder: neither
    //    builds a course on it.
    const ownerId = "fc_owner";
    const folderId = "fc_folder";
    await subjectFolder(ownerId, folderId, [["fc_mat", "Mechanics"]]);
    const graphId = folderGraphId(folderId);
    ok((await countOf(sql`select count(*)::int as n from material_topic_graphs where graph_id = ${graphId}`)) === 1, "the folder has a graph");
    {
      const removal = hold(async (tx) => {
        await lectureKg.lockFolderGraphs(tx, [folderId]);
        await tx.execute(sqlTag`delete from material_topic_graphs where graph_id = ${graphId}`);
      });
      await removal.taken;
      const first = settle(folderCourse.createFolderCourse(ownerId, folderId));
      const second = settle(folderCourse.createFolderCourse(ownerId, folderId));
      await waitFor("both creators to wait for the folder", async () => (await waiting()) >= 2);
      await removal.release();
      const [a, b] = await Promise.all([first, second]);
      ok(isNoGraph(a.error) && isNoGraph(b.error), `both creators report the missing graph (${String(a.error)}, ${String(b.error)})`);
      ok(
        (await countOf(sql`select count(*)::int as n from courses where owner_id = ${ownerId}`)) === 0 &&
          (await countOf(sql`select count(*)::int as n from lesson_generation_jobs where owner_id = ${ownerId}`)) === 0,
        "no course or lesson job is left on a missing graph",
      );
    }

    // The graph back.
    await sql`update material_kg_jobs set status = 'queued', attempts = 0 where material_id = 'fc_mat'`;
    const again = await lectureKg.claimNextLectureKgJob({ workerId: "fc_worker_2" });
    await processLectureKgJob(again!, {
      invokeGraph: async () => JSON.stringify({
        title: "Mechanics",
        subject: "Physics",
        topics: ["Kinematics", "Dynamics", "Energy"].map((name) => ({
          name,
          concepts: ["Definition", "Law", "Application"].map((concept) => ({ name: `${name} ${concept}`, sources: ["S1"] })),
        })),
      }),
      invokeOrder: async () => "0",
    });

    // 2. Two creators that both found no course: one creates it, the other
    //    gets the same course; one course, one first-lesson job.
    let courseId: string;
    {
      const busy = hold((tx) => lectureKg.lockFolderGraphs(tx, [folderId]));
      await busy.taken;
      const first = settle(folderCourse.createFolderCourse(ownerId, folderId));
      const second = settle(folderCourse.createFolderCourse(ownerId, folderId));
      await waitFor("both creators to wait for the folder", async () => (await waiting()) >= 2);
      await busy.release();
      const [a, b] = await Promise.all([first, second]);
      ok(!a.error && !b.error, `both creators succeed (${String(a.error ?? b.error)})`);
      ok(a.value!.courseId === b.value!.courseId, "both get the same course");
      ok([a.value!.created, b.value!.created].filter(Boolean).length === 1, "exactly one of them created it");
      courseId = a.value!.courseId;
      ok((await countOf(sql`select count(*)::int as n from courses where owner_id = ${ownerId}`)) === 1, "one course");
      const jobs = await sql`select lesson_id from lesson_generation_jobs where course_id = ${courseId}`;
      const [firstLesson] = await sql`select id from lessons where course_id = ${courseId} order by sort_key limit 1`;
      ok(jobs.length === 1 && jobs[0].lesson_id === firstLesson.id, "one job, for the first lesson");
    }

    // 3. A course nothing has started (a creation that failed midway): asking
    //    again starts its first lesson; a started course is reused as it is.
    {
      await sql`delete from lesson_generation_jobs where course_id = ${courseId}`;
      await sql`update lessons set status = 'planned' where course_id = ${courseId}`;
      const reused = await folderCourse.createFolderCourse(ownerId, folderId);
      const [first] = await sql`select id from lessons where course_id = ${courseId} order by sort_key limit 1`;
      const jobs = await sql`select lesson_id from lesson_generation_jobs where course_id = ${courseId}`;
      ok(!reused.created && reused.courseId === courseId, "the course is reused");
      ok(jobs.length === 1 && jobs[0].lesson_id === first.id, "asking again queues the course's first lesson");
      const repeat = await folderCourse.createFolderCourse(ownerId, folderId);
      ok(
        repeat.courseId === courseId && (await countOf(sql`select count(*)::int as n from lesson_generation_jobs where course_id = ${courseId}`)) === 1,
        "a started course is reused as it is",
      );
    }

    // 4. A sync waits for a rebuild holding the folder.
    {
      const rebuild = hold((tx) => lectureKg.lockFolderGraphs(tx, [folderId]));
      await rebuild.taken;
      let settled = false;
      const syncing = folderCourse.syncFolderCourse(ownerId, folderId).then((result) => { settled = true; return result; });
      await new Promise((resolve) => setTimeout(resolve, 300));
      ok(!settled, "a sync waits for the folder's graph lock");
      await rebuild.release();
      ok((await syncing).courseId === courseId, "the sync then completes");
    }

    // 5. An unstarted course whose graph is already gone (its creator stopped
    //    before settling): asking again removes it and reports the graph.
    {
      await sql`delete from lesson_generation_jobs where course_id = ${courseId}`;
      await sql`update lessons set status = 'planned' where course_id = ${courseId}`;
      await sql`delete from material_topic_graphs where graph_id = ${graphId}`;
      const result = await settle(folderCourse.createFolderCourse(ownerId, folderId));
      ok(isNoGraph(result.error), `the missing graph is reported (${String(result.error)})`);
      ok((await countOf(sql`select count(*)::int as n from courses where id = ${courseId}`)) === 0, "the orphaned unstarted course is removed");
    }

    // 6. The graph is replaced (one of two lectures deleted) while creation
    //    waits for the folder: the course is built on the graph as it is.
    {
      const owner = "fc_owner_2";
      const folder = "fc_folder_2";
      await subjectFolder(owner, folder, [["fc_optics", "Optics"], ["fc_mechanics", "Mechanics"]]);
      const removal = hold(async (tx) => {
        await lectureKg.lockFolderGraphs(tx, [folder]);
        await tx.execute(sqlTag`delete from learning_materials where id = 'fc_optics'`);
        await rebuildFolderGraph(owner, folder, tx);
      });
      await removal.taken;
      const creating = folderCourse.createFolderCourse(owner, folder);
      await waitFor("creation to wait for the folder", async () => (await waiting()) >= 1);
      await removal.release();
      const created = await creating;
      ok(created.created, "the course is created");
      const [current] = await sql`select graph from material_topic_graphs where graph_id = ${folderGraphId(folder)}`;
      const topicIds = new Set((current.graph.topics as { topicId: string }[]).map((topic) => topic.topicId));
      const [job] = await sql`select l.topic_id from lesson_generation_jobs j join lessons l on l.id = j.lesson_id where j.course_id = ${created.courseId}`;
      ok(Boolean(job) && topicIds.has(job.topic_id), `the first lesson is on a topic of the current graph (${job?.topic_id})`);
      const lessonRows = await sql`select topic_id from lessons where course_id = ${created.courseId}`;
      ok(lessonRows.every((row) => topicIds.has(row.topic_id)), "every lesson is anchored to the current graph");
    }

    // 7. A lecture deletion queued right behind creation removes the first
    //    lesson's concepts: the queued first lesson goes with its job, and the
    //    course starts again from the first lesson the graph can still teach.
    {
      const owner = "fc_owner_3";
      const folder = "fc_folder_3";
      await subjectFolder(owner, folder, [["fc3_sound", "Sound"], ["fc3_light", "Light"]]);
      // Job inserts held, so creation stops inside its locked transaction.
      const jobsHeld = hold((tx) => tx.execute(sqlTag`lock table lesson_generation_jobs in share row exclusive mode`));
      await jobsHeld.taken;
      const creating = folderCourse.createFolderCourse(owner, folder);
      await waitFor("creation to wait on the job insert", async () => (await waiting()) >= 1);
      // The deletion takes the folder right after creation, then pauses.
      const removal = hold((tx) => lectureKg.lockFolderGraphs(tx, [folder]));
      await waitFor("the deletion to queue behind creation", async () => (await waiting()) >= 2);
      await jobsHeld.release();
      const created = await creating;
      await removal.taken;
      ok(created.created, "the course is created");
      const [original] = await sql`select j.id as job_id, j.lesson_id from lesson_generation_jobs j where j.course_id = ${created.courseId}`;
      ok(Boolean(original), "creation queued its first lesson");
      await removal.release();
      await getDb().transaction(async (tx) => {
        await lectureKg.lockFolderGraphs(tx, [folder]);
        await tx.execute(sqlTag`delete from learning_materials where id = 'fc3_sound'`);
        await rebuildFolderGraph(owner, folder, tx);
      });
      ok(
        (await countOf(sql`select count(*)::int as n from lessons where id = ${original.lesson_id}`)) === 0 &&
          (await countOf(sql`select count(*)::int as n from lesson_generation_jobs where id = ${original.job_id}`)) === 0,
        "the original first lesson and its job are gone",
      );
      const [current] = await sql`select graph from material_topic_graphs where graph_id = ${folderGraphId(folder)}`;
      const topicIds = new Set((current.graph.topics as { topicId: string }[]).map((topic) => topic.topicId));
      const jobs = await sql`select j.lesson_id, j.status, l.topic_id, l.status as lesson_status from lesson_generation_jobs j join lessons l on l.id = j.lesson_id
                             where j.course_id = ${created.courseId}`;
      ok(jobs.length === 1 && jobs[0].status === "queued" && jobs[0].lesson_status === "generating", `one queued job (${JSON.stringify(jobs)})`);
      ok(topicIds.has(jobs[0].topic_id), `the restarted first lesson is on the current graph (${jobs[0].topic_id})`);
      const context = await settle(loadLessonGenerationContext({ ownerId: owner, courseId: created.courseId, lessonId: jobs[0].lesson_id }));
      ok(!context.error, `the queued lesson's generation context loads (${String(context.error)})`);
    }

    // 8. Course deletion against folder settlement and against a lesson
    //    enqueue: the course is locked first everywhere, so neither deadlocks.
    {
      const owner = "fc_owner_4";
      const folder = "fc_folder_4";
      await subjectFolder(owner, folder, [["fc4_heat", "Heat"]]);
      const first = await folderCourse.createFolderCourse(owner, folder);
      await sql`delete from lesson_generation_jobs where course_id = ${first.courseId}`;
      await sql`update lessons set status = 'planned' where course_id = ${first.courseId}`;

      // Settlement waits for a deletion holding the course, then builds anew.
      const deletion = hold((tx) => tx.execute(sqlTag`delete from courses where id = ${first.courseId}`));
      await deletion.taken;
      const settling = settle(folderCourse.createFolderCourse(owner, folder));
      await waitFor("settlement to wait for the course", async () => (await waiting()) >= 1);
      await deletion.release();
      const rebuilt = await settling;
      ok(!rebuilt.error && rebuilt.value!.created && rebuilt.value!.courseId !== first.courseId, `a new course replaces the deleted one (${String(rebuilt.error)})`);
      ok((await countOf(sql`select count(*)::int as n from lesson_generation_jobs where course_id = ${rebuilt.value!.courseId}`)) === 1, "its first lesson is queued");

      // An enqueue holding its lesson (job insert held) and a deletion of the
      // course: the deletion waits for the enqueue instead of deadlocking.
      const courseId4 = rebuilt.value!.courseId;
      await sql`delete from lesson_generation_jobs where course_id = ${courseId4}`;
      await sql`update lessons set status = 'planned' where course_id = ${courseId4}`;
      const [lesson] = await sql`select id from lessons where course_id = ${courseId4} order by sort_key limit 1`;
      const jobsHeld = hold((tx) => tx.execute(sqlTag`lock table lesson_generation_jobs in share row exclusive mode`));
      await jobsHeld.taken;
      const enqueuing = settle(enqueueLessonGenerationJob({ ownerId: owner, courseId: courseId4, lessonId: lesson.id }));
      await waitFor("the enqueue to wait on the job insert", async () => (await waiting()) >= 1);
      const deleting = settle(getDb().transaction((tx) => tx.execute(sqlTag`delete from courses where id = ${courseId4}`)));
      await waitFor("the deletion to wait", async () => (await waiting()) >= 2);
      await jobsHeld.release();
      const [enqueued, deleted] = await Promise.all([enqueuing, deleting]);
      ok(!enqueued.error && !deleted.error, `enqueue and deletion both finish (${String(enqueued.error ?? deleted.error)})`);
      ok((await countOf(sql`select count(*)::int as n from courses where id = ${courseId4}`)) === 0, "the course is deleted after the enqueue");
    }

    // 9. Every lesson of a course leaves the graph while the rest of the
    //    folder is already mastered: the course is refilled under its id from
    //    the current graph and started again; a later request reuses it.
    {
      const owner = "fc_owner_5";
      const folder = "fc_folder_5";
      await subjectFolder(owner, folder, [["fc5_waves", "Waves"], ["fc5_optics", "Optics"]]);
      const graph5 = folderGraphId(folder);
      const [record] = await sql`select graph from material_topic_graphs where graph_id = ${graph5}`;
      const opticsConcepts = (record.graph.topics as { topicId: string; conceptIds: { conceptId: string }[] }[])
        .filter((topic) => topic.topicId.includes("optic"))
        .flatMap((topic) => topic.conceptIds.map((concept) => concept.conceptId));
      ok(opticsConcepts.length > 0, "the second lecture has concepts");
      const { upsertConceptMasteryByOwner } = await import("../src/lib/mastery/owner-store");
      for (const conceptId of opticsConcepts) await upsertConceptMasteryByOwner(owner, graph5, conceptId, "mastered", 1);
      const created = await folderCourse.createFolderCourse(owner, folder);
      const before = await sql`select concept_ids from lessons where course_id = ${created.courseId}`;
      ok(before.every((row) => !(row.concept_ids as string[]).some((id) => opticsConcepts.includes(id))), "the outline skips the mastered lecture");
      await getDb().transaction(async (tx) => {
        await lectureKg.lockFolderGraphs(tx, [folder]);
        await tx.execute(sqlTag`delete from learning_materials where id = 'fc5_waves'`);
        await rebuildFolderGraph(owner, folder, tx);
      });
      const after = await sql`select id, concept_ids from lessons where course_id = ${created.courseId} order by sort_key`;
      ok(after.length > 0 && after.every((row) => (row.concept_ids as string[]).every((id) => opticsConcepts.includes(id))), `the course is refilled from the current graph (${after.length} lessons)`);
      const jobs = await sql`select lesson_id, status from lesson_generation_jobs where course_id = ${created.courseId}`;
      ok(jobs.length === 1 && jobs[0].lesson_id === after[0].id && jobs[0].status === "queued", "and starts again from its first lesson");
      const again = await folderCourse.createFolderCourse(owner, folder);
      ok(again.courseId === created.courseId && !again.created, "a later request gets the same course");
    }

    // 10. A first lesson part-generated (preview blocks published, slice
    //     yielded), or being generated, when its lecture is deleted: it is
    //     removed with its job, the worker's fenced writes find nothing, and
    //     the course starts again.
    {
      const owner = "fc_owner_6";
      const folder = "fc_folder_6";
      const store = await import("../src/lib/courses/lesson-generation-jobs");
      const claimFirst = async (courseId: string, workerId: string) => {
        await sql`update lesson_generation_jobs set created_at = now() - interval '1 day' where course_id = ${courseId} and status = 'queued'`;
        const claim = await store.claimNextLessonGenerationJob({ workerId, expireExhausted: false });
        ok(claim?.job.courseId === courseId, `the course's job is claimed (${workerId})`);
        return { jobId: claim!.job.id, workerId, leaseToken: claim!.leaseToken, lessonId: claim!.job.lessonId };
      };
      const deleteLecture = (id: string) => getDb().transaction(async (tx) => {
        await lectureKg.lockFolderGraphs(tx, [folder]);
        await tx.execute(sqlTag`delete from learning_materials where id = ${id}`);
        await rebuildFolderGraph(owner, folder, tx);
      });
      await subjectFolder(owner, folder, [["fc6_a", "Atoms"], ["fc6_b", "Bonds"], ["fc6_c", "Cells"]]);
      const created = await folderCourse.createFolderCourse(owner, folder);

      const partial = await claimFirst(created.courseId, "w_partial");
      const preview = [{ id: "blk_preview", type: "text" as const, title: "Intro", markdown: "A first look." }];
      ok((await store.publishPartialLessonBlocks(partial, { blocks: preview })).ok, "a preview is published");
      ok((await store.yieldLessonGenerationJob(partial)).ok, "the slice yields");
      await deleteLecture("fc6_a");
      ok((await countOf(sql`select count(*)::int as n from lessons where id = ${partial.lessonId}`)) === 0, "the part-generated lesson is removed");
      const [restarted] = await sql`select lesson_id from lesson_generation_jobs where course_id = ${created.courseId} and status = 'queued'`;
      ok(Boolean(restarted) && restarted.lesson_id !== partial.lessonId, "the course starts again");

      const running = await claimFirst(created.courseId, "w_running");
      await deleteLecture("fc6_b");
      ok((await countOf(sql`select count(*)::int as n from lessons where id = ${running.lessonId}`)) === 0, "the lesson being generated is removed");
      ok(!(await store.publishPartialLessonBlocks(running, { blocks: preview })).ok, "its worker's preview write is fenced out");
      ok(!(await store.publishLessonAndCompleteJob(running, { title: "Late", blocks: preview, estimatedMinutes: 5 })).ok, "and so is its publication");
      const [next] = await sql`select j.lesson_id, l.topic_id from lesson_generation_jobs j join lessons l on l.id = j.lesson_id where j.course_id = ${created.courseId}`;
      const context = await settle(loadLessonGenerationContext({ ownerId: owner, courseId: created.courseId, lessonId: next.lesson_id }));
      ok(!context.error, `the restarted lesson's context loads (${String(context.error)})`);
    }

    // 11. The folder's last lecture is deleted through the real material
    //     deletion: a course with nothing generated is removed with the graph;
    //     one with a generated lesson keeps it (and the graph) and loses the rest.
    {
      const { deleteMaterial } = await import("../src/lib/materials/store");
      const owner = "fc_owner_7";
      const folder = "fc_folder_7";
      await subjectFolder(owner, folder, [["fc7_only", "Gravity"]]);
      const created = await folderCourse.createFolderCourse(owner, folder);
      await deleteMaterial(owner, "fc7_only");
      ok((await countOf(sql`select count(*)::int as n from courses where id = ${created.courseId}`)) === 0, "a course with nothing generated is removed");
      ok((await countOf(sql`select count(*)::int as n from material_topic_graphs where graph_id = ${folderGraphId(folder)}`)) === 0, "and so is the graph");
      const after = await settle(folderCourse.createFolderCourse(owner, folder));
      ok(isNoGraph(after.error), "creating again reports the missing graph");

      const ownerB = "fc_owner_8";
      const folderB = "fc_folder_8";
      await subjectFolder(ownerB, folderB, [["fc8_only", "Magnetism"]]);
      const kept = await folderCourse.createFolderCourse(ownerB, folderB);
      const [generated] = await sql`select id from lessons where course_id = ${kept.courseId} order by sort_key limit 1`;
      await sql`update lesson_generation_jobs set status = 'completed' where course_id = ${kept.courseId}`;
      await sql`update lessons set status = 'generated', blocks = '[]'::jsonb where id = ${generated.id}`;
      await deleteMaterial(ownerB, "fc8_only");
      const left = await sql`select id from lessons where course_id = ${kept.courseId}`;
      ok(left.length === 1 && left[0].id === generated.id, "only the generated lesson stays");
      ok((await countOf(sql`select count(*)::int as n from material_topic_graphs where graph_id = ${folderGraphId(folderB)}`)) === 1, "the graph stays for it");
      const reused = await folderCourse.createFolderCourse(ownerB, folderB);
      ok(reused.courseId === kept.courseId && !reused.created, "the course is reused");
      // The kept graph only resolves the generated lesson: nothing new is
      // offered, a sync adds nothing, and no course is built on it.
      const state = await folderCourse.loadFolderCourseState(ownerB, folderB);
      ok(state?.newConceptCount === 0, `no new concepts are offered (${state?.newConceptCount})`);
      const synced = await folderCourse.syncFolderCourse(ownerB, folderB);
      ok(synced.added === 0, "a sync recreates nothing");
      ok(
        (await countOf(sql`select count(*)::int as n from lessons where course_id = ${kept.courseId}`)) === 1 &&
          (await countOf(sql`select count(*)::int as n from lesson_generation_jobs where course_id = ${kept.courseId} and status <> 'completed'`)) === 0,
        "no lesson or job came back",
      );
      await sql`update courses set archived_at = now() where id = ${kept.courseId}`;
      const fresh = await settle(folderCourse.createFolderCourse(ownerB, folderB));
      ok(isNoGraph(fresh.error), "with that course archived, no new course is built on the kept graph");
    }

    // 13. A lesson anchored by its topic alone (a remediation lesson) goes
    //     with its topic, and a remediation can no longer target that topic.
    {
      const owner = "fc_owner_10";
      const folder = "fc_folder_10";
      const { resolveRemediationTarget } = await import("../src/lib/courses/course-topic");
      await subjectFolder(owner, folder, [["fc10_a", "Acids"], ["fc10_b", "Bases"]]);
      const created = await folderCourse.createFolderCourse(owner, folder);
      const [first] = await sql`select id, topic_id from lessons where course_id = ${created.courseId} order by sort_key limit 1`;
      await sql`update lesson_generation_jobs set status = 'completed' where course_id = ${created.courseId}`;
      await sql`update lessons set status = 'generated', blocks = '[]'::jsonb where id = ${first.id}`;
      const { insertPlannedLesson } = await import("../src/lib/courses/store");
      await insertPlannedLesson({ id: "rem_fc10", courseId: created.courseId, ownerId: owner, topicId: first.topic_id, title: "Practice", role: "remediation", sortKey: 1.5 });
      await enqueueLessonGenerationJob({ ownerId: owner, courseId: created.courseId, lessonId: "rem_fc10" });
      const teachableBefore = await resolveRemediationTarget(getDb(), { courseId: created.courseId, ownerId: owner, topicId: first.topic_id, conceptId: null });
      ok(teachableBefore?.topicId === first.topic_id, "the remediation's topic is taught");
      await getDb().transaction(async (tx) => {
        await lectureKg.lockFolderGraphs(tx, [folder]);
        await tx.execute(sqlTag`delete from learning_materials where id = 'fc10_a'`);
        await rebuildFolderGraph(owner, folder, tx);
      });
      ok((await countOf(sql`select count(*)::int as n from lessons where id = 'rem_fc10'`)) === 0, "the queued remediation lesson goes with its topic");
      ok((await countOf(sql`select count(*)::int as n from lessons where id = ${first.id}`)) === 1, "the generated lesson stays");
      const teachableAfter = await resolveRemediationTarget(getDb(), { courseId: created.courseId, ownerId: owner, topicId: first.topic_id, conceptId: null });
      ok(teachableAfter === null, "a remediation can no longer target the removed topic");
    }

    // 14. A graph the previous runtime kept after the folder's last lecture
    //     went still lists that lecture: with no ready lecture of the folder
    //     behind it, it teaches nothing new either.
    {
      const owner = "fc_owner_11";
      const folder = "fc_folder_11";
      const { resolveRemediationTarget } = await import("../src/lib/courses/course-topic");
      await subjectFolder(owner, folder, [["fc11_only", "Optics"]]);
      const created = await folderCourse.createFolderCourse(owner, folder);
      const [first] = await sql`select id, topic_id from lessons where course_id = ${created.courseId} order by sort_key limit 1`;
      await sql`update lesson_generation_jobs set status = 'completed' where course_id = ${created.courseId}`;
      await sql`update lessons set status = 'generated', blocks = '[]'::jsonb where id = ${first.id}`;
      // The old deletion: the lecture goes, the graph row and the outline are left as they were.
      await sql`delete from learning_materials where id = 'fc11_only'`;
      const [kept] = await sql`select material_ids from material_topic_graphs where graph_id = ${folderGraphId(folder)}`;
      ok((kept.material_ids as string[]).includes("fc11_only"), "the kept graph still lists the deleted lecture");
      await refusesPlannedLesson(owner, created.courseId, first.id, "deleted");
      // Completing the generated lesson proposes no lesson that cannot be
      // written: the course completes, or the next lesson already written.
      {
        const outline = await sql`select id from lessons where course_id = ${created.courseId} order by sort_key`;
        ok(outline.length >= 3, `the kept outline still lists lessons not written (${outline.length})`);
        const completed = await (await progressJob(owner, created.courseId, first.id))();
        ok(!completed.error && completed.decision?.kind === "course_complete", `with none written after it, the course completes (${String(completed.error)}: ${completed.decision?.kind} ${completed.decision?.targetLessonId ?? ""})`);
        const done = await completions(owner, created.courseId);
        ok(done.events === 1 && done.achievements === 1, `the completion event and achievement are recorded (${JSON.stringify(done)})`);
        await sql`update lessons set status = 'generated', blocks = '[]'::jsonb where id = ${outline[2].id}`;
        const next = await (await progressJob(owner, created.courseId, first.id))();
        ok(!next.error && next.decision?.kind === "next" && next.decision.targetLessonId === outline[2].id, `the next lesson written is proposed, past one that is not (${String(next.error)}: ${next.decision?.targetLessonId})`);
      }
      await sql`delete from lessons where course_id = ${created.courseId} and id <> ${first.id}`;
      const state = await folderCourse.loadFolderCourseState(owner, folder);
      ok(state?.newConceptCount === 0, `no new concepts are offered (${state?.newConceptCount})`);
      ok((await folderCourse.syncFolderCourse(owner, folder)).added === 0, "a sync adds nothing");
      ok((await resolveRemediationTarget(getDb(), { courseId: created.courseId, ownerId: owner, topicId: first.topic_id, conceptId: null })) === null, "no remediation targets it");
      await sql`update courses set archived_at = now() where id = ${created.courseId}`;
      const fresh = await settle(folderCourse.createFolderCourse(owner, folder));
      ok(isNoGraph(fresh.error), `no new course is built on it (${String(fresh.error)})`);
      ok((await countOf(sql`select count(*)::int as n from courses where owner_id = ${owner}`)) === 1, "no second course");
    }

    // 14b. The same when the old runtime turned the last lecture into a
    //      reference: the file and its chunks stay, the graph still lists it.
    {
      const owner = "fc_owner_13";
      const folder = "fc_folder_13";
      await subjectFolder(owner, folder, [["fc13_only", "Sound"]]);
      const created = await folderCourse.createFolderCourse(owner, folder);
      const [first] = await sql`select id from lessons where course_id = ${created.courseId} order by sort_key limit 1`;
      await sql`update lesson_generation_jobs set status = 'completed' where course_id = ${created.courseId}`;
      await sql`update lessons set status = 'generated', blocks = '[]'::jsonb where id = ${first.id}`;
      await sql`update learning_materials set role = 'reference', kg_status = 'skipped' where id = 'fc13_only'`;
      await refusesPlannedLesson(owner, created.courseId, first.id, "made a reference");
    }

    // 14c. Deleting the folder of such a graph retires it before detaching it
    //      (lessons not generated yet go, its file list is emptied), so the
    //      detached graph teaches nothing either; a graph the previous runtime
    //      detached still listing a deleted lecture is refused too; and a
    //      folder whose graph still teaches leaves it as a snapshot its
    //      course goes on from.
    {
      const { deleteFolder } = await import("../src/lib/materials/folders");
      const { courseGraphTeachable } = await import("../src/lib/materials/folder-graph-teachable");
      const { resolveRemediationTarget } = await import("../src/lib/courses/course-topic");
      const { insertPlannedLesson } = await import("../src/lib/courses/store");
      const startedCourse = async (key: string, subject: string) => {
        const owner = `fc_owner_14c_${key}`;
        const folder = `fc_folder_14c_${key}`;
        const lecture = `fc14c_${key}`;
        await subjectFolder(owner, folder, [[lecture, subject]]);
        const created = await folderCourse.createFolderCourse(owner, folder);
        const [first] = await sql`select id, topic_id from lessons where course_id = ${created.courseId} order by sort_key limit 1`;
        await sql`update lesson_generation_jobs set status = 'completed' where course_id = ${created.courseId}`;
        await sql`update lessons set status = 'generated', blocks = '[]'::jsonb where id = ${first.id}`;
        const plannedCount = () => countOf(sql`select count(*)::int as n from lessons where course_id = ${created.courseId} and status = 'planned'`);
        ok((await plannedCount()) > 0, `the course has planned lessons (${key})`);
        return { owner, folder, lecture, courseId: created.courseId, first, plannedCount };
      };
      const keptGraph = async (folder: string) =>
        (await sql`select folder_id, material_ids from material_topic_graphs where graph_id = ${folderGraphId(folder)}`)[0];

      for (const how of ["deleted", "made a reference"] as const) {
        const key = how === "deleted" ? "del" : "ref";
        const { owner, folder, lecture, courseId, first, plannedCount } = await startedCourse(key, how === "deleted" ? "Heat" : "Light");
        if (how === "deleted") await sql`delete from learning_materials where id = ${lecture}`;
        else await sql`update learning_materials set role = 'reference', kg_status = 'skipped' where id = ${lecture}`;
        ok(await deleteFolder(owner, folder), `the folder is deleted (${how})`);
        const graph = await keptGraph(folder);
        ok(
          Boolean(graph) && graph.folder_id === null && (graph.material_ids as string[]).length === 0,
          `the graph stays for the generated lesson, detached and with no files (${how}: ${JSON.stringify(graph)})`,
        );
        ok((await plannedCount()) === 0, `the lessons not generated yet went (${how})`);
        ok(
          (await resolveRemediationTarget(getDb(), { courseId, ownerId: owner, topicId: first.topic_id, conceptId: null })) === null,
          `no remediation targets the detached graph (${how})`,
        );
        // One left by the previous runtime is refused on the detached graph.
        await insertPlannedLesson({ id: `planned_14c_${key}`, courseId, ownerId: owner, topicId: first.topic_id, title: "Later", role: "new", sortKey: 9 });
        await refusesPlannedLesson(owner, courseId, first.id, `${how}, then the folder deleted`);
      }

      {
        const { owner, folder, lecture, courseId, first } = await startedCourse("old", "Gases");
        // The previous runtime: the lecture went, then the folder, the graph
        // detached still listing the lecture.
        await sql`delete from learning_materials where id = ${lecture}`;
        await sql`update material_topic_graphs set folder_id = null where graph_id = ${folderGraphId(folder)}`;
        await sql`delete from material_folders where id = ${folder}`;
        ok(((await keptGraph(folder)).material_ids as string[]).includes(lecture), "the detached graph still lists the deleted lecture");
        await refusesPlannedLesson(owner, courseId, first.id, "detached by the previous runtime");
      }

      {
        // The same with a reference of the folder left: it sources no concept.
        const { owner, folder, lecture, courseId, first } = await startedCourse("oldref", "Echoes");
        const reference = "fc14c_oldref_r";
        await sql`insert into learning_materials (id, owner_id, title, file_name, mime_type, byte_length, content_sha256, char_count, chunk_count, folder_id, role, position, order_source)
                  values (${reference}, ${owner}, ${reference}, ${`${reference}.md`}, 'text/markdown', 60, ${`sha_${reference}`}, 60, 1, ${folder}, 'reference', 9, 'filename')`;
        await getDb().transaction(async (tx) => {
          await lectureKg.lockFolderGraphs(tx, [folder]);
          await rebuildFolderGraph(owner, folder, tx);
        });
        ok(((await keptGraph(folder)).material_ids as string[]).includes(reference), "the graph lists the reference");
        await sql`delete from learning_materials where id = ${lecture}`;
        const inbox = "fc_inbox_oldref";
        await sql`insert into material_folders (id, owner_id, name, kind, created_at, updated_at) values (${inbox}, ${owner}, 'Unsorted', 'unsorted', now(), now())`;
        await sql`update learning_materials set folder_id = ${inbox} where id = ${reference}`;
        await sql`update material_topic_graphs set folder_id = null where graph_id = ${folderGraphId(folder)}`;
        await sql`delete from material_folders where id = ${folder}`;
        await refusesPlannedLesson(owner, courseId, first.id, "detached by the previous runtime, a reference left");
        ok(
          (await resolveRemediationTarget(getDb(), { courseId, ownerId: owner, topicId: first.topic_id, conceptId: null })) === null,
          "no remediation targets it",
        );
      }

      {
        // A material-set course whose graph is gone teaches nothing new.
        const { owner, courseId } = await startedCourse("gone", "Waves");
        await sql`update courses set graph_id = 'mat_0000000000000000' where id = ${courseId}`;
        ok(!(await courseGraphTeachable(getDb(), { courseId, ownerId: owner })), "a course on a missing material graph is not teachable");
      }

      {
        const { owner, folder, lecture, courseId, plannedCount } = await startedCourse("live", "Tides");
        const before = await plannedCount();
        ok(await deleteFolder(owner, folder), "the folder with a live graph is deleted");
        const graph = await keptGraph(folder);
        ok(graph.folder_id === null && (graph.material_ids as string[]).includes(lecture), "its graph is kept as it was, detached");
        ok((await plannedCount()) === before, "the course keeps its planned lessons");
        ok(await courseGraphTeachable(getDb(), { courseId, ownerId: owner }), "the snapshot still teaches");
        const [planned] = await sql`select id from lessons where course_id = ${courseId} and status = 'planned' order by sort_key limit 1`;
        const queued = await enqueueLessonGenerationJob({ ownerId: owner, courseId, lessonId: planned.id });
        ok(queued.kind === "queued", `its next lesson is queued (${queued.kind})`);
      }
    }

    // 15. A concept two lectures share is placed in the earlier one; when
    //     the other lecture moves first, the concept goes with it while its
    //     old topic stays. A remediation of it follows the concept.
    {
      const owner = "fc_owner_12";
      const folder = "fc_folder_12";
      const { resolveRemediationTarget } = await import("../src/lib/courses/course-topic");
      await subjectFolder(owner, folder, [["fc12_a", "Optics"]]);
      await addLecture(owner, folder, "fc12_b", 2, "Lenses", [{
        name: "Lenses Basics",
        concepts: [{ name: "Optics Basics Idea", sources: ["S1"], sameAs: "K1" }, { name: "Lenses Basics Rule", sources: ["S1"] }],
      }]);
      const created = await folderCourse.createFolderCourse(owner, folder);
      const graphOf = async () => {
        const [row] = await sql`select graph from material_topic_graphs where graph_id = ${folderGraphId(folder)}`;
        return row.graph as { topics: { topicId: string; conceptIds: { conceptId: string; name: string }[] }[] };
      };
      const before = await graphOf();
      const oldTopic = before.topics.find((topic) => topic.conceptIds.some((concept) => concept.name === "Optics Basics Idea"))!;
      const shared = oldTopic.conceptIds.find((concept) => concept.name === "Optics Basics Idea")!.conceptId;
      const target = (conceptId: string | null) =>
        resolveRemediationTarget(getDb(), { courseId: created.courseId, ownerId: owner, topicId: oldTopic.topicId, conceptId });
      const placed = await target(shared);
      ok(placed?.topicId === oldTopic.topicId && placed.conceptIds.join() === shared, "the remediation is placed on the concept's topic");

      await getDb().transaction(async (tx) => {
        await lectureKg.lockFolderGraphs(tx, [folder]);
        await tx.execute(sqlTag`update learning_materials set position = case id when 'fc12_b' then 1 else 2 end where id in ('fc12_a', 'fc12_b')`);
        await rebuildFolderGraph(owner, folder, tx);
      });
      const after = await graphOf();
      const newTopic = after.topics.find((topic) => topic.conceptIds.some((concept) => concept.conceptId === shared))!;
      ok(newTopic.topicId !== oldTopic.topicId && after.topics.some((topic) => topic.topicId === oldTopic.topicId), "the concept moved and its old topic stayed");
      const moved = await target(shared);
      ok(moved?.topicId === newTopic.topicId && moved.conceptIds.join() === shared, `the remediation follows the concept (${moved?.topicId})`);
      ok((await target("no_such_concept")) === null, "a concept the graph lost retires the remediation");
      const legacy = await target(null);
      ok(legacy?.topicId === oldTopic.topicId && legacy.conceptIds.length === 0, "a decision without a concept keeps its topic");
    }

    // 16. A lesson being written from a lecture that is deleted meanwhile,
    //     its concept kept by another lecture (which grounds it now): the
    //     content written from the old sources is not published; written
    //     from the context read again, it is.
    {
      const owner = "fc_owner_16";
      const folder = "fc_folder_16";
      const jobs = await import("../src/lib/courses/lesson-generation-jobs");
      const { deleteMaterial } = await import("../src/lib/materials/store");
      const { currentGroundingKey } = await import("../src/lib/courses/lesson-grounding");
      await subjectFolder(owner, folder, [["fc16_a", "Prisms"]]);
      await addLecture(owner, folder, "fc16_b", 2, "Mirrors", [{
        name: "Mirrors Basics",
        concepts: [{ name: "Prisms Basics Idea", sources: ["S1"], sameAs: "K1" }, { name: "Mirrors Basics Rule", sources: ["S1"] }],
      }]);
      const created = await folderCourse.createFolderCourse(owner, folder);
      const [first] = await sql`select id, concept_ids from lessons where course_id = ${created.courseId} order by sort_key limit 1`;
      const [{ graph }] = await sql`select graph from material_topic_graphs where graph_id = ${folderGraphId(folder)}`;
      const shared = (graph as { topics: { conceptIds: { conceptId: string; name: string }[] }[] }).topics
        .flatMap((topic) => topic.conceptIds)
        .find((concept) => concept.name === "Prisms Basics Idea")!.conceptId;
      ok((first.concept_ids as string[]).includes(shared), "the first lesson teaches the shared concept");
      await sql`update lesson_generation_jobs set status = 'completed' where status in ('queued', 'running') and course_id <> ${created.courseId}`;
      const claim = await jobs.claimNextLessonGenerationJob({ workerId: "w_fc16" });
      ok(claim?.job.lessonId === first.id, "the first lesson's job is claimed");
      const fence = { jobId: claim!.job.id, workerId: claim!.workerId, leaseToken: claim!.leaseToken };
      const lessonRef = { ownerId: owner, courseId: created.courseId, lessonId: first.id };
      const read = await loadLessonGenerationContext(lessonRef);
      ok(read.groundingKey === (await currentGroundingKey(getDb(), lessonRef)), "the context carries the lesson's grounding");
      const content = { title: "Prisms", blocks: [{ id: "b1", type: "text" as const, content: "Light bends." }], estimatedMinutes: 5 };
      await sql`update lessons set status = 'generating' where id = ${first.id}`;
      ok((await jobs.publishPartialLessonBlocks(fence, { blocks: content.blocks, groundingKey: read.groundingKey })).ok, "a preview is published");

      ok((await deleteMaterial(owner, "fc16_a")).ok, "the first lecture is deleted");
      const now = await currentGroundingKey(getDb(), lessonRef);
      ok(now !== null && now !== read.groundingKey, "the lesson stays, grounded on the other lecture");
      const [cleared] = await sql`select status, blocks from lessons where id = ${first.id}`;
      ok(cleared.status === "generating" && cleared.blocks === null, "the preview written from the deleted lecture is cleared");
      const stalePreview = await jobs.publishPartialLessonBlocks(fence, { blocks: content.blocks, groundingKey: read.groundingKey });
      ok(!stalePreview.ok && stalePreview.reason === "grounding_changed", "a preview from the old sources is not published again");
      ok((await sql`select blocks from lessons where id = ${first.id}`)[0].blocks === null, "the preview stays cleared");
      const stale = await jobs.publishLessonAndCompleteJob(fence, { ...content, groundingKey: read.groundingKey });
      ok(!stale.ok && stale.reason === "grounding_changed", `content from the old sources is not published (${JSON.stringify(stale)})`);
      const [unpublished] = await sql`select status from lessons where id = ${first.id}`;
      const [running] = await sql`select status from lesson_generation_jobs where id = ${fence.jobId}`;
      ok(unpublished.status !== "generated" && running.status === "running", "nothing was written");

      const reread = await loadLessonGenerationContext(lessonRef);
      ok(reread.groundingKey === now, "the context read again has the new grounding");
      ok((await jobs.publishPartialLessonBlocks(fence, { blocks: content.blocks, groundingKey: reread.groundingKey })).ok, "a preview from the current sources is published");
      const fresh = await jobs.publishLessonAndCompleteJob(fence, { ...content, groundingKey: reread.groundingKey });
      ok(fresh.ok, "content from the current sources is published");
    }

    // 12. An archived folder course is unarchived after creation's locked
    //     lookup found no active one, just before its insert: the scope
    //     conflict sends creation back under the lock, which returns the
    //     restored course as it is (its failed job untouched).
    {
      const owner = "fc_owner_9";
      const folder = "fc_folder_9";
      await subjectFolder(owner, folder, [["fc9_only", "Thermo"]]);
      const archived = await folderCourse.createFolderCourse(owner, folder);
      await sql`update lesson_generation_jobs set status = 'failed', attempts = 3 where course_id = ${archived.courseId}`;
      await sql`update lessons set status = 'planned' where course_id = ${archived.courseId}`;
      await sql`update courses set archived_at = now() where id = ${archived.courseId}`;
      // Course inserts are held by a transaction that then unarchives.
      let unarchive = () => {};
      let locked = () => {};
      const go = new Promise<void>((resolve) => { unarchive = resolve; });
      const lockTaken = new Promise<void>((resolve) => { locked = resolve; });
      const holder = getDb().transaction(async (tx) => {
        await tx.execute(sqlTag`lock table courses in share row exclusive mode`);
        locked();
        await go;
        await tx.execute(sqlTag`update courses set archived_at = null where id = ${archived.courseId}`);
      });
      await lockTaken;
      const creating = settle(folderCourse.createFolderCourse(owner, folder));
      await waitFor("creation to wait on the course insert", async () => (await waiting()) >= 1);
      unarchive();
      await holder;
      const result = await creating;
      ok(!result.error, `creation finishes (${String(result.error)})`);
      ok(result.value?.courseId === archived.courseId && !result.value.created, "it returns the restored course, not a new one");
      ok((await countOf(sql`select count(*)::int as n from courses where owner_id = ${owner}`)) === 1, "no second course");
      const [job] = await sql`select status, attempts from lesson_generation_jobs where course_id = ${archived.courseId}`;
      ok(job.status === "failed" && job.attempts === 3, "the restored course's failed job is left as it was");
    }

    // ── 17. A hand-picked material-set course: the graph, the course and its
    //    first job are saved holding the files, after the model call ───────
    {
      const { deleteMaterial } = await import("../src/lib/materials/store");
      const { prepareMaterialGraph } = await import("../src/lib/materials/material-graph-store");
      const { settleMaterialSetCourse } = await import("../src/lib/materials/material-set-course");
      const graphJson = (subject: string) => JSON.stringify({
        title: subject,
        subject,
        topics: ["Basics", "Laws"].map((name) => ({
          name: `${subject} ${name}`,
          concepts: ["Idea", "Rule"].map((concept) => ({ name: `${subject} ${name} ${concept}`, sources: ["S1"] })),
        })),
      });
      const uploaded = async (owner: string, id: string) => {
        await seedUser(sql, owner);
        const inbox = `fc17_inbox_${owner}`;
        await sql`insert into material_folders (id, owner_id, name, kind, created_at, updated_at) values (${inbox}, ${owner}, 'Unsorted', 'unsorted', now(), now())`;
        await sql`insert into learning_materials (id, owner_id, title, file_name, mime_type, byte_length, content_sha256, char_count, chunk_count, folder_id, role, position, order_source)
                  values (${id}, ${owner}, ${id}, ${`${id}.md`}, 'text/markdown', 60, ${`sha_${id}`}, 60, 1, ${inbox}, 'reference', 1, 'filename')`;
        await sql`insert into learning_material_chunks (material_id, ordinal, owner_id, text, char_count)
                  values (${id}, 0, ${owner}, 'Sound travels as a pressure wave.', 33)`;
        const [row] = await sql`select * from learning_materials where id = ${id}`;
        return { id: row.id as string, title: row.title as string } as Parameters<typeof prepareMaterialGraph>[0]["materials"][number];
      };
      const settleCourse = (owner: string, id: string, prepared: NonNullable<Awaited<ReturnType<typeof prepareMaterialGraph>>>) =>
        settleMaterialSetCourse({ ownerId: owner, materialIds: [id], prepared, language: "en", summary: "From your file" });

      {
        // The file is deleted while the model designs the graph.
        const owner = "fc17_during";
        const material = await uploaded(owner, "fc17_during_m");
        const prepared = await prepareMaterialGraph({ ownerId: owner, materials: [material], language: "en" }, async () => {
          ok((await deleteMaterial(owner, material.id)).ok, "the file is deleted during the model call");
          return graphJson("Sound");
        });
        ok(Boolean(prepared?.draft), "the model's graph is prepared");
        const result = await settle(settleCourse(owner, material.id, prepared!));
        ok(!result.error && result.value === null, `nothing is settled on a deleted file (${String(result.error)})`);
        ok((await countOf(sql`select count(*)::int as n from material_topic_graphs where owner_id = ${owner}`)) === 0, "no graph is saved");
        ok((await countOf(sql`select count(*)::int as n from courses where owner_id = ${owner}`)) === 0, "no course is saved");
        ok((await countOf(sql`select count(*)::int as n from lesson_generation_jobs where owner_id = ${owner}`)) === 0, "no job is queued");
      }

      {
        // A deletion that comes while the course is saved waits, then finds it.
        const owner = "fc17_while";
        const material = await uploaded(owner, "fc17_while_m");
        const prepared = await prepareMaterialGraph({ ownerId: owner, materials: [material], language: "en" }, async () => graphJson("Heat"));
        const holder = hold((tx) => tx.execute(sqlTag`select id from users where id = ${owner} for update`));
        await holder.taken;
        const settling = settle(settleCourse(owner, material.id, prepared!));
        await waitFor("the creator to hold the file and wait on its owner row", async () => (await waiting()) >= 1);
        const deleting = settle(deleteMaterial(owner, material.id));
        await waitFor("the deletion to wait on the creator", async () => (await waiting()) >= 2);
        await holder.release();
        const created = await settling;
        const deleted = await deleting;
        ok(!created.error && created.value?.isNewCourse === true && Boolean(created.value.enqueued.job), `the course is created with its first job (${String(created.error)})`);
        ok(!deleted.error && deleted.value?.ok === false && deleted.value.reason === "in_use", "the deletion is refused: the course uses the file");
        ok((await countOf(sql`select count(*)::int as n from learning_materials where id = ${material.id}`)) === 1, "the file stays");

        // The same set again reuses the course in the transaction.
        const again = await settleCourse(owner, material.id, { ...prepared!, draft: null });
        ok(again?.course.id === created.value?.course.id && again?.isNewCourse === false, "the same files reuse their course");
      }

      {
        // The set's archived course is restored just before the new one is
        // inserted: the scope conflict sends creation round again, which
        // reuses the restored course.
        const owner = "fc17_unarchive";
        const material = await uploaded(owner, "fc17_unarchive_m");
        const prepared = await prepareMaterialGraph({ ownerId: owner, materials: [material], language: "en" }, async () => graphJson("Light"));
        const archived = await settleCourse(owner, material.id, prepared!);
        await sql`update courses set archived_at = now() where id = ${archived!.course.id}`;
        let unarchive = () => {};
        let locked = () => {};
        const go = new Promise<void>((resolve) => { unarchive = resolve; });
        const lockTaken = new Promise<void>((resolve) => { locked = resolve; });
        const holder = getDb().transaction(async (tx) => {
          await tx.execute(sqlTag`lock table courses in share row exclusive mode`);
          locked();
          await go;
          await tx.execute(sqlTag`update courses set archived_at = null where id = ${archived!.course.id}`);
        });
        await lockTaken;
        const creating = settle(settleCourse(owner, material.id, { ...prepared!, draft: null }));
        await waitFor("creation to wait on the course insert", async () => (await waiting()) >= 1);
        unarchive();
        await holder;
        const result = await creating;
        ok(!result.error, `creation finishes (${String(result.error)})`);
        ok(result.value?.course.id === archived!.course.id && result.value?.isNewCourse === false, "it returns the restored course");
        ok((await countOf(sql`select count(*)::int as n from courses where owner_id = ${owner}`)) === 1, "no second course");
      }

      {
        // The set's active course is deleted while creation looks it up: the
        // lookup waits for the deletion and builds a new course.
        const owner = "fc17_deleted";
        const material = await uploaded(owner, "fc17_deleted_m");
        const prepared = await prepareMaterialGraph({ ownerId: owner, materials: [material], language: "en" }, async () => graphJson("Optics"));
        const existing = await settleCourse(owner, material.id, prepared!);
        let commit = () => {};
        let deleted = () => {};
        const go = new Promise<void>((resolve) => { commit = resolve; });
        const deleteTaken = new Promise<void>((resolve) => { deleted = resolve; });
        const deleter = getDb().transaction(async (tx) => {
          await tx.execute(sqlTag`delete from courses where id = ${existing!.course.id}`);
          deleted();
          await go;
        });
        await deleteTaken;
        const creating = settle(settleCourse(owner, material.id, { ...prepared!, draft: null }));
        await waitFor("creation to wait on the deleted course", async () => (await waiting()) >= 1);
        commit();
        await deleter;
        const result = await creating;
        ok(!result.error, `creation finishes (${String(result.error)})`);
        ok(result.value?.isNewCourse === true && result.value.course.id !== existing!.course.id && Boolean(result.value.enqueued.job), "a new course is created with its first job");

        // A deletion arriving after the lookup waits for creation, which
        // reuses the course and queues its first lesson.
        await sql`delete from lesson_generation_jobs where course_id = ${result.value!.course.id}`;
        const holder = hold((tx) => tx.execute(sqlTag`select id from users where id = ${owner} for update`));
        await holder.taken;
        const reusing = settle(settleCourse(owner, material.id, { ...prepared!, draft: null }));
        await waitFor("creation to hold the course and wait on its owner row", async () => (await waiting()) >= 1);
        const removing = settle(sql`delete from courses where id = ${result.value!.course.id}`);
        await waitFor("the deletion to wait on creation", async () => (await waiting()) >= 2);
        await holder.release();
        const reused = await reusing;
        await removing;
        ok(!reused.error && reused.value?.course.id === result.value!.course.id && reused.value.isNewCourse === false, `creation reuses the course it held (${String(reused.error)})`);
        ok((await countOf(sql`select count(*)::int as n from courses where owner_id = ${owner}`)) === 0, "the deletion then goes through");
      }
    }

    // ── 18. A generated lesson kept after its lecture was deleted (its
    //    concepts left the graph with it) is completed: the jobs after it
    //    read it as published and finish ─────────────────────────────────
    {
      const { deleteMaterial } = await import("../src/lib/materials/store");
      const progressJobs = await import("../src/lib/courses/learning-progress-jobs");
      const extractorJobs = await import("../src/lib/courses/extractor-jobs");
      const { processLearningProgressJob } = await import("../src/lib/courses/learning-progress-processor");
      const { processExtractorJob } = await import("../src/lib/courses/extractor-processor");
      const owner = "fc18_owner";
      const folder = "fc18_folder";
      await subjectFolder(owner, folder, [["fc18_a", "Optics"], ["fc18_b", "Acoustics"]]);
      const { courseId } = await folderCourse.createFolderCourse(owner, folder);
      const [graphRow] = await sql`select concept_sources from material_topic_graphs where graph_id = ${folderGraphId(folder)}`;
      const sources = graphRow.concept_sources as Record<string, { materialId: string }[]>;
      const fromA = new Set(Object.entries(sources).filter(([, refs]) => refs.every((ref) => ref.materialId === "fc18_a")).map(([id]) => id));
      const lessonRows = await sql`select id, concept_ids, topic_id from lessons where course_id = ${courseId} order by sort_key`;
      const lessonA = lessonRows.find((row) => (row.concept_ids as string[]).length > 0 && (row.concept_ids as string[]).every((id) => fromA.has(id)));
      ok(Boolean(lessonA), "a lesson teaches only the first lecture's concepts");
      const quiz = [{ id: "q_fc18", type: "quiz", title: "Check", questions: [{ id: "q1", kind: "single", question: "Light bends?", choices: [{ id: "a", text: "Yes" }, { id: "b", text: "No" }], correctId: "a", conceptId: (lessonA!.concept_ids as string[])[0] }] }];
      await sql`update lesson_generation_jobs set status = 'completed' where course_id = ${courseId}`;
      await sql`update lessons set status = 'generated', blocks = ${sql.json(quiz)} where id = ${lessonA!.id}`;

      ok((await deleteMaterial(owner, "fc18_a")).ok, "the first lecture is deleted");
      const [kept] = await sql`select status, topic_id from lessons where id = ${lessonA!.id}`;
      ok(kept?.status === "generated", "the generated lesson is kept");
      const [graphAfter] = await sql`select graph from material_topic_graphs where graph_id = ${folderGraphId(folder)}`;
      const topicsAfter = (graphAfter.graph as { topics: { topicId: string; conceptIds: { conceptId: string }[] }[] }).topics;
      ok(!topicsAfter.some((topic) => topic.conceptIds.some((concept) => fromA.has(concept.conceptId))), "its concepts left the graph");

      await sql`delete from learning_progress_jobs`;
      await sql`delete from extractor_jobs`;
      const input = { ownerId: owner, courseId, lessonId: lessonA!.id as string, graphId: folderGraphId(folder) };
      await progressJobs.enqueueLearningProgressJob(input);
      await extractorJobs.enqueueExtractorJob(input);
      const progressClaim = await progressJobs.claimNextLearningProgressJob({ workerId: "w_fc18" });
      const progress = await settle(processLearningProgressJob(progressClaim!));
      ok(!progress.error && ["next", "course_complete"].includes(progress.value?.decisionKind ?? ""), `learning progress decides the next step (${String(progress.error)}: ${progress.value?.decisionKind})`);
      const [progressRow] = await sql`select status from learning_progress_jobs where lesson_id = ${lessonA!.id}`;
      ok(progressRow.status === "completed", "the learning progress job completes");
      const extractorClaim = await extractorJobs.claimNextExtractorJob({ workerId: "w_fc18" });
      const extracted = await settle(processExtractorJob(extractorClaim!, { distill: (async () => []) as never }));
      ok(!extracted.error, `fact extraction runs (${String(extracted.error)})`);
      const [extractorRow] = await sql`select status from extractor_jobs where lesson_id = ${lessonA!.id}`;
      ok(extractorRow.status === "completed", "the extraction job completes");
    }

    // ── 19. The same for a generated lesson anchored by its topic alone (an
    //    older remediation lesson, no concept ids) whose topic left the graph.
    {
      const { deleteMaterial, } = await import("../src/lib/materials/store");
      const { insertPlannedLesson } = await import("../src/lib/courses/store");
      const extractorJobs = await import("../src/lib/courses/extractor-jobs");
      const { processExtractorJob } = await import("../src/lib/courses/extractor-processor");
      const owner = "fc19_owner";
      const folder = "fc19_folder";
      await subjectFolder(owner, folder, [["fc19_a", "Acids"], ["fc19_b", "Bases"]]);
      const { courseId } = await folderCourse.createFolderCourse(owner, folder);
      const [first] = await sql`select id, topic_id from lessons where course_id = ${courseId} order by sort_key limit 1`;
      await sql`update lesson_generation_jobs set status = 'completed' where course_id = ${courseId}`;
      await sql`update lessons set status = 'generated', blocks = '[]'::jsonb where id = ${first.id}`;
      await insertPlannedLesson({ id: "rem_fc19", courseId, ownerId: owner, topicId: first.topic_id, title: "Practice acids", role: "remediation", sortKey: 1.5 });
      await sql`update lessons set status = 'generated', blocks = '[]'::jsonb where id = 'rem_fc19'`;
      ok((await deleteMaterial(owner, "fc19_a")).ok, "the lecture of its topic is deleted");
      const [kept] = await sql`select status, concept_ids from lessons where id = 'rem_fc19'`;
      ok(kept?.status === "generated" && (kept.concept_ids as string[]).length === 0, "the topic-only remediation lesson is kept");
      const run = await progressJob(owner, courseId, "rem_fc19");
      const progress = await run();
      ok(!progress.error && progress.status === "completed", `learning progress completes for it (${String(progress.error)})`);
      await sql`delete from extractor_jobs`;
      await extractorJobs.enqueueExtractorJob({ ownerId: owner, courseId, lessonId: "rem_fc19", graphId: folderGraphId(folder) });
      const extractorClaim = await extractorJobs.claimNextExtractorJob({ workerId: "w_fc19" });
      const extracted = await settle(processExtractorJob(extractorClaim!, { distill: (async () => []) as never }));
      ok(!extracted.error, `fact extraction runs for it (${String(extracted.error)})`);
    }

    // ── 20. A generated lesson kept after the folder's last lecture went (the
    //    graph stays, with no file behind it) is answered wrongly: no
    //    remediation is proposed, which could only be refused; the course
    //    completes instead.
    {
      const { deleteMaterial } = await import("../src/lib/materials/store");
      const owner = "fc20_owner";
      const folder = "fc20_folder";
      await subjectFolder(owner, folder, [["fc20_only", "Gravity"]]);
      const { courseId } = await folderCourse.createFolderCourse(owner, folder);
      const [generated] = await sql`select id, concept_ids from lessons where course_id = ${courseId} order by sort_key limit 1`;
      await sql`update lesson_generation_jobs set status = 'completed' where course_id = ${courseId}`;
      await sql`update lessons set status = 'generated', blocks = '[]'::jsonb where id = ${generated.id}`;
      await deleteMaterial(owner, "fc20_only");
      ok((await countOf(sql`select count(*)::int as n from lessons where course_id = ${courseId}`)) === 1, "only the generated lesson stays");
      const conceptId = (generated.concept_ids as string[])[0];
      const run = await progressJob(owner, courseId, generated.id, [{ conceptId, correct: false }]);
      const progress = await run();
      ok(!progress.error && progress.decision?.kind === "course_complete", `the course completes, no remediation (${String(progress.error)}: ${progress.decision?.kind})`);
      const [mastery] = await sql`select status from generated_concept_mastery where owner_id = ${owner} and concept_id = ${conceptId}`;
      ok(mastery?.status === "weak", "the answer is still recorded as evidence");
      const done = await completions(owner, courseId);
      ok(done.events === 1 && done.achievements === 1, `the completion event and achievement are recorded (${JSON.stringify(done)})`);
    }

    // ── 21. A rebuild changing the outline while the decision is made: the
    //    decision waits for it and targets a lesson the outline still has.
    {
      const owner = "fc21_owner";
      const folder = "fc21_folder";
      await subjectFolder(owner, folder, [["fc21_a", "Optics"], ["fc21_b", "Acoustics"]]);
      const { courseId } = await folderCourse.createFolderCourse(owner, folder);
      const outline = await sql`select id from lessons where course_id = ${courseId} order by sort_key`;
      ok(outline.length >= 4, `the outline has lessons to drop (${outline.length})`);
      await sql`update lesson_generation_jobs set status = 'completed' where course_id = ${courseId}`;
      await sql`update lessons set status = 'generated', blocks = '[]'::jsonb where id = ${outline[0].id}`;

      // The lesson after the completed one is removed by a rebuild that
      // commits while the job decides.
      const run = await progressJob(owner, courseId, outline[0].id);
      const rebuild = hold(async (tx) => {
        await tx.execute(sqlTag`select id from courses where id = ${courseId} for update`);
        await tx.execute(sqlTag`delete from lessons where id = ${outline[1].id}`);
      });
      await rebuild.taken;
      const deciding = run();
      await Promise.race([waitFor("the decision to wait for the rebuild", async () => (await waiting()) >= 1), deciding]);
      await rebuild.release();
      const progress = await deciding;
      ok(!progress.error && progress.decision?.kind === "next" && progress.decision.targetLessonId === outline[2].id, `the next lesson is one the outline still has (${String(progress.error)}: ${progress.decision?.targetLessonId})`);

      // The same when every lesson after it goes: the course completes.
      await sql`update lessons set status = 'generated', blocks = '[]'::jsonb where id = ${outline[2].id}`;
      const runLast = await progressJob(owner, courseId, outline[2].id);
      const rebuildAll = hold(async (tx) => {
        await tx.execute(sqlTag`select id from courses where id = ${courseId} for update`);
        await tx.execute(sqlTag`delete from lessons where course_id = ${courseId} and sort_key > (select sort_key from lessons where id = ${outline[2].id})`);
      });
      await rebuildAll.taken;
      const decidingLast = runLast();
      await Promise.race([waitFor("the last decision to wait for the rebuild", async () => (await waiting()) >= 1), decidingLast]);
      await rebuildAll.release();
      const last = await decidingLast;
      ok(!last.error && last.decision?.kind === "course_complete", `the course completes (${String(last.error)}: ${last.decision?.kind})`);
      const done = await completions(owner, courseId);
      ok(done.events === 1 && done.achievements === 1, `the completion event and achievement are recorded (${JSON.stringify(done)})`);
    }

    // ── 22. An upload into a folder being deleted: whichever takes the
    //    folder first, the deletion goes through and the file is not lost.
    {
      const { insertMaterial, MaterialFolderGoneError } = await import("../src/lib/materials/store");
      const { deleteFolder } = await import("../src/lib/materials/folders");
      const prepared = (name: string) => ({
        title: name,
        fileName: `${name}.md`,
        mimeType: "text/markdown",
        format: "markdown" as const,
        byteLength: 40,
        contentSha256: `sha_upload_${name}`,
        charCount: 40,
        pageCount: null,
        language: "en" as const,
        chunks: [{ ordinal: 0, text: `${name} explained.`, heading: null, pageStart: null, pageEnd: null, charCount: 20 }],
      });
      const owner = "fc22_owner";

      // The deletion first: the upload waits for it and finds the folder gone.
      {
        const folder = "fc22_folder_a";
        await subjectFolder(owner, folder, [["fc22_a1", "Heat"]]);
        const pause = hold((tx) => tx.execute(sqlTag`select id from learning_materials where id = 'fc22_a1' for update`));
        await pause.taken;
        const deleting = settle(deleteFolder(owner, folder));
        await waitFor("the deletion to hold the folder and wait on its file", async () => (await waiting()) >= 1);
        const uploading = settle(insertMaterial(owner, prepared("late"), { folderId: folder, role: "lecture" }));
        await Promise.race([waitFor("the upload to wait for the deletion", async () => (await waiting()) >= 2), uploading]);
        await pause.release();
        const [deleted, uploaded] = [await deleting, await uploading];
        ok(!deleted.error && deleted.value === true, `the folder is deleted (${String(deleted.error)})`);
        ok(uploaded.error instanceof MaterialFolderGoneError, `the upload finds the folder gone (${String(uploaded.error)})`);
      }

      // The upload first: the deletion waits for it and moves the new file.
      {
        const folder = "fc22_folder_b";
        await sql`insert into material_folders (id, owner_id, name, kind, created_at, updated_at) values (${folder}, ${owner}, ${folder}, 'subject', now(), now())`;
        const pause = hold((tx) => tx.execute(sqlTag`select id from material_folders where id = ${folder} for update`));
        await pause.taken;
        const uploading = settle(insertMaterial(owner, prepared("early"), { folderId: folder, role: "lecture" }));
        await waitFor("the upload to wait on the folder row", async () => (await waiting()) >= 1);
        const deleting = settle(deleteFolder(owner, folder));
        await waitFor("the deletion to wait", async () => (await waiting()) >= 2);
        await pause.release();
        const [uploaded, deleted] = [await uploading, await deleting];
        ok(!uploaded.error && uploaded.value?.duplicate === false, `the upload lands (${String(uploaded.error)})`);
        ok(!deleted.error && deleted.value === true, `the folder is deleted (${String(deleted.error)})`);
        const [moved] = await sql`select f.kind from learning_materials m join material_folders f on f.id = m.folder_id where m.id = ${uploaded.value!.material.id}`;
        ok(moved?.kind === "unsorted", "the uploaded file moved to Unsorted");
      }
    }

    // ── 23. Two folders deleted at once both append to Unsorted: their files
    //    get distinct positions, each folder's as one group.
    {
      const { deleteFolder, ensureUnsortedFolder } = await import("../src/lib/materials/folders");
      const owner = "fc23_owner";
      await seedUser(sql, owner);
      const inbox = await ensureUnsortedFolder(owner);
      const file = async (id: string, folder: string, position: number) => {
        await sql`insert into learning_materials (id, owner_id, title, file_name, mime_type, byte_length, content_sha256, char_count, chunk_count, folder_id, role, position, order_source)
                  values (${id}, ${owner}, ${id}, ${`${id}.md`}, 'text/markdown', 60, ${`sha_${id}`}, 60, 1, ${folder}, 'reference', ${position}, 'upload')`;
      };
      await file("fc23_inbox", inbox.id, 1);
      for (const folder of ["fc23_a", "fc23_b"]) {
        await sql`insert into material_folders (id, owner_id, name, kind, created_at, updated_at) values (${folder}, ${owner}, ${folder}, 'subject', now(), now())`;
        await file(`${folder}_1`, folder, 1);
        await file(`${folder}_2`, folder, 2);
      }
      const pause = hold((tx) => tx.execute(sqlTag`select id from learning_materials where id = 'fc23_a_2' for update`));
      await pause.taken;
      const deletingA = settle(deleteFolder(owner, "fc23_a"));
      await waitFor("the first deletion to wait on its file", async () => (await waiting()) >= 1);
      const deletingB = settle(deleteFolder(owner, "fc23_b"));
      await Promise.race([waitFor("the second deletion to wait for the first", async () => (await waiting()) >= 2), deletingB]);
      await pause.release();
      const [a, b] = [await deletingA, await deletingB];
      ok(!a.error && !b.error && a.value === true && b.value === true, `both folders are deleted (${String(a.error)}, ${String(b.error)})`);
      const rows = await sql`select id, position from learning_materials where owner_id = ${owner} and folder_id = ${inbox.id} order by position`;
      const positions = rows.map((row) => row.position as number);
      ok(new Set(positions).size === positions.length && positions.length === 5, `positions in Unsorted are distinct (${positions.join(",")})`);
      const order = rows.map((row) => (row.id as string).slice(0, 6)).join(",");
      ok(order === "fc23_i,fc23_a,fc23_a,fc23_b,fc23_b", `each folder's files stay together (${order})`);
    }

    // ── 24. A folder deleted while a lesson's progress is decided: the
    //    deletion waits for the decision (it locks the graph's courses), and
    //    the detached graph still teaches remediation afterwards.
    {
      const { deleteFolder } = await import("../src/lib/materials/folders");
      const { courseGraphTeachable } = await import("../src/lib/materials/folder-graph-teachable");
      const owner = "fc24_owner";
      const folder = "fc24_folder";
      await subjectFolder(owner, folder, [["fc24_a", "Heat"]]);
      const { courseId } = await folderCourse.createFolderCourse(owner, folder);
      const [first] = await sql`select id, concept_ids from lessons where course_id = ${courseId} order by sort_key limit 1`;
      await sql`update lesson_generation_jobs set status = 'completed' where course_id = ${courseId}`;
      await sql`update lessons set status = 'generated', blocks = '[]'::jsonb where id = ${first.id}`;
      const deciding = hold(async (tx) => {
        await tx.execute(sqlTag`select id from courses where id = ${courseId} for key share`);
        ok(await courseGraphTeachable(tx, { courseId, ownerId: owner }), "the decision reads the course's graph as teachable");
      });
      await deciding.taken;
      const deleting = settle(deleteFolder(owner, folder));
      await Promise.race([waitFor("the deletion to wait for the decision", async () => (await waiting()) >= 1), deleting]);
      ok((await countOf(sql`select count(*)::int as n from material_folders where id = ${folder}`)) === 1, "the folder is still there while the decision runs");
      await deciding.release();
      const deleted = await deleting;
      ok(!deleted.error && deleted.value === true, `the folder is then deleted (${String(deleted.error)})`);
      ok(await courseGraphTeachable(getDb(), { courseId, ownerId: owner }), "the detached graph still teaches");
      const progress = await (await progressJob(owner, courseId, first.id, [{ conceptId: (first.concept_ids as string[])[0], correct: false }]))();
      ok(!progress.error && progress.decision?.kind === "remediation", `a weak concept is remediated from it (${String(progress.error)}: ${progress.decision?.kind})`);
    }

    // ── 25. Upkeep retires the graphs the previous runtime kept teaching
    //    nothing (14, 14b, 14c above): their courses lose the lessons that
    //    can no longer be written and keep the generated ones, so the course
    //    reads as finished once those are; a graph that teaches is untouched.
    {
      const { retireUnteachableMaterialGraphs } = await import("../src/lib/materials/retire-graphs");
      const { getCourse } = await import("../src/lib/courses/store");
      const { summarizeCourse, currentCourseLesson } = await import("../src/lib/courses/types");
      const lessonsOf = (owner: string) => sql`select l.status from lessons l join courses c on c.id = l.course_id where c.owner_id = ${owner}`;
      const [legacy] = await sql`select id from courses where owner_id = 'fc_owner_13'`;
      ok((await lessonsOf("fc_owner_13")).some((row) => row.status === "planned"), "the legacy course still lists lessons not written");
      // A folder course, and a detached graph that still teaches (24).
      const teachableBefore = [(await lessonsOf("fc21_owner")).length, (await lessonsOf("fc24_owner")).length];

      // A sweep out of budget stops between graphs and says it is not done.
      let starts = 0;
      const cut = await retireUnteachableMaterialGraphs({ canStart: () => starts++ < 1 });
      ok(cut.retired === 1 && !cut.done, `a cut-short batch retires one graph and is not done (${cut.retired}, ${cut.done})`);
      const rest = await retireUnteachableMaterialGraphs();
      ok(cut.retired + rest.retired >= 3 && rest.done, `the next one retires the rest (${rest.retired}, ${rest.done})`);
      for (const owner of ["fc_owner_13", "fc_owner_14c_old", "fc_owner_14c_oldref"]) {
        const left = await lessonsOf(owner);
        ok(left.length > 0 && left.every((row) => row.status === "generated"), `only generated lessons stay (${owner}: ${left.map((row) => row.status).join(",")})`);
      }
      ok(
        (await countOf(sql`select count(*)::int as n from material_topic_graphs where owner_id in ('fc_owner_13', 'fc_owner_14c_old', 'fc_owner_14c_oldref') and jsonb_array_length(material_ids) > 0`)) === 0,
        "their graphs' file lists are emptied",
      );
      const teachableAfter = [(await lessonsOf("fc21_owner")).length, (await lessonsOf("fc24_owner")).length];
      ok(teachableAfter.join() === teachableBefore.join(), `courses on graphs that teach keep their outline (${teachableBefore.join()} → ${teachableAfter.join()})`);

      await sql`update lessons set progress = 'completed' where course_id = ${legacy.id}`;
      const course = await getCourse(legacy.id, "fc_owner_13");
      const summary = summarizeCourse(course!);
      ok(summary.lessons.every((lesson) => lesson.progress === "completed"), "the course reads as finished");
      ok(summary.currentLesson?.status === "generated" && currentCourseLesson(course!)?.status === "generated", "and resumes on a written lesson");
      const again = await retireUnteachableMaterialGraphs();
      ok(again.retired === 0 && again.done, "a further run finds nothing left to retire");
    }

    // ── 26. A folder deleted while its course is created or synced: the
    //    deletion wins the folder's lock and keeps the graph (detached) for
    //    the course on it, archived or not; neither request then starts or
    //    extends a course in the folder's name from that snapshot.
    {
      const { deleteFolder } = await import("../src/lib/materials/folders");
      const { lockFolderGraphs } = await import("../src/lib/materials/lecture-kg-jobs");
      for (const mode of ["create", "sync"] as const) {
        const owner = `fc26_owner_${mode}`;
        const folder = `fc26_folder_${mode}`;
        await subjectFolder(owner, folder, [[`fc26_${mode}_a`, "Tides"], [`fc26_${mode}_b`, "Currents"]]);
        const { courseId } = await folderCourse.createFolderCourse(owner, folder);
        const [first] = await sql`select id from lessons where course_id = ${courseId} order by sort_key limit 1`;
        await sql`update lesson_generation_jobs set status = 'completed' where course_id = ${courseId}`;
        await sql`update lessons set status = 'generated', blocks = '[]'::jsonb where id = ${first.id}`;
        // Archived, a creation would start a new course; with lessons
        // missing, a sync would add them back.
        if (mode === "create") await sql`update courses set archived_at = now() where id = ${courseId}`;
        else await sql`delete from lessons where course_id = ${courseId} and id <> ${first.id}`;
        const footprint = async () => [
          await countOf(sql`select count(*)::int as n from courses where owner_id = ${owner}`),
          await countOf(sql`select count(*)::int as n from lessons where owner_id = ${owner}`),
          await countOf(sql`select count(*)::int as n from lesson_generation_jobs where owner_id = ${owner}`),
        ].join();
        const before = await footprint();

        const gate = hold((tx) => lockFolderGraphs(tx, [folder]));
        await gate.taken;
        const deleting = settle(deleteFolder(owner, folder));
        await Promise.race([waitFor(`the deletion to wait for the folder lock (${mode})`, async () => (await waiting()) >= 1), deleting]);
        const acting = settle(mode === "create" ? folderCourse.createFolderCourse(owner, folder) : folderCourse.syncFolderCourse(owner, folder));
        await Promise.race([waitFor(`the ${mode} to queue behind it`, async () => (await waiting()) >= 2), acting]);
        await gate.release();
        const deleted = await deleting;
        ok(!deleted.error && deleted.value === true, `the deletion goes first (${mode}: ${String(deleted.error)})`);
        const result = await acting;
        ok(
          result.error instanceof folderCourse.FolderCourseError && result.error.code === "folder_not_found",
          `the ${mode} finds the folder gone (${String(result.error)})`,
        );
        const [graph] = await sql`select folder_id from material_topic_graphs where graph_id = ${folderGraphId(folder)}`;
        ok(graph && graph.folder_id === null, `the graph stays, detached, for the course on it (${mode})`);
        const after = await footprint();
        ok(after === before, `no course, lesson or job is added from it (${mode}: ${before} → ${after})`);
      }
    }
  } finally {
    await teardownTestDb(sql);
  }
  finish(NAME);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
