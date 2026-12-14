import { NextResponse } from "next/server";
import { ObjectId } from "mongodb";
import { accessDenied, canReadKid, getSession, type AccessCode, type SessionRecord } from "@/lib/auth";
import { getDb } from "@/lib/db";
import { chapterDriveDate } from "@/lib/drives";
import { lessonSubjects, parseSubjects, type ProgressLevel, type Subject, type SubjectEntry } from "@/lib/lessons";

type KidAccess = { _id: ObjectId; chapter: string; name: string };
type Lesson = {
  _id: ObjectId;
  childId: ObjectId;
  driveId?: ObjectId | null;
  volunteerName: string;
  taught: string;
  homework: string;
  privateFeedback: string;
  subjects?: SubjectEntry[];
  /** Legacy single-subject fields from notes saved before multi-subject support. */
  subject?: Subject | null;
  progress?: ProgressLevel | null;
  createdAt: Date;
  source?: "pre_vidyalog" | "session";
  dateKnown?: boolean;
  volunteerCodeId?: ObjectId;
  /** Set when an admin or manager recorded the session afterwards for the volunteer who taught it. */
  lateEntry?: { byCodeId: ObjectId; byName: string; byRole: string; at: Date };
};

type NoteBody = { taught?: unknown; homework?: unknown; privateFeedback?: unknown; subjects?: unknown };

function readNote(body: NoteBody | null) {
  return {
    taught: typeof body?.taught === "string" ? body.taught.trim().slice(0, 4000) : "",
    homework: typeof body?.homework === "string" ? body.homework.trim().slice(0, 2000) : "",
    privateFeedback: typeof body?.privateFeedback === "string" ? body.privateFeedback.trim().slice(0, 2000) : "",
    subjects: parseSubjects(body?.subjects),
  };
}

export async function GET(_request: Request, context: RouteContext<"/api/kids/[id]/lessons">) {
  try {
    const session = await getSession();
    if (!session) return accessDenied(session, "");
    const { id } = await context.params;
    if (!ObjectId.isValid(id)) return NextResponse.json({ error: "Child not found." }, { status: 404 });
    const db = await getDb();
    const childId = new ObjectId(id);
    const kid = await db.collection<KidAccess>("kids").findOne({ _id: childId });
    if (!kid || !canReadKid(session, childId, kid.chapter)) return NextResponse.json({ error: "Child not found." }, { status: 404 });
    const lessons = await db.collection<Lesson>("lessons").find({ childId }).sort({ createdAt: -1 }).toArray();
    const latestVolunteerLesson = session.role === "volunteer" && session.driveId
      ? await db.collection<Lesson>("lessons").findOne({ childId, driveId: session.driveId, volunteerCodeId: session.codeId, source: { $ne: "pre_vidyalog" } }, { sort: { createdAt: -1 } })
      : null;
    return NextResponse.json({
      kid: { id: kid._id.toString(), name: kid.name },
      lessons: lessons.map((lesson) => {
        const canEdit = Boolean(latestVolunteerLesson && lesson._id.equals(latestVolunteerLesson._id));
        return {
          id: lesson._id.toString(), driveId: lesson.driveId?.toString() ?? null, volunteerName: lesson.volunteerName,
          taught: lesson.taught, homework: lesson.homework, subjects: lessonSubjects(lesson),
          privateFeedback: session.role === "volunteer" ? null : lesson.privateFeedback,
          source: lesson.source ?? "session", dateKnown: lesson.dateKnown ?? true,
          canEdit,
          editablePrivateFeedback: canEdit ? lesson.privateFeedback : null,
          addedLaterBy: lesson.lateEntry?.byName ?? null,
          coordinatorCanEdit: Boolean(lesson.lateEntry) && ["admin", "manager"].includes(session.role),
          createdAt: lesson.createdAt.toISOString(),
        };
      }),
    });
  } catch {
    return NextResponse.json({ error: "Learning history is unavailable." }, { status: 503 });
  }
}

export async function POST(request: Request, context: RouteContext<"/api/kids/[id]/lessons">) {
  try {
    const session = await getSession();
    if (!session || !["volunteer", "admin", "manager"].includes(session.role)) return accessDenied(session, "Only volunteers, admins, and managers can add learning history.");
    const { id } = await context.params;
    if (!ObjectId.isValid(id)) return NextResponse.json({ error: "Child not found." }, { status: 404 });
    const body = await request.json().catch(() => null) as (NoteBody & { source?: unknown; date?: unknown }) | null;
    if (body?.source === "late") {
      if (!["admin", "manager"].includes(session.role)) return NextResponse.json({ error: "Only admins and managers can add a missed session." }, { status: 403 });
      return addLateEntry(session, new ObjectId(id), body as LateBody);
    }
    const isHistorical = ["admin", "manager"].includes(session.role) && body?.source === "pre_vidyalog";
    if (session.role === "volunteer" && body?.source !== undefined) return NextResponse.json({ error: "Volunteers can only add session notes." }, { status: 403 });
    if (["admin", "manager"].includes(session.role) && !isHistorical) return NextResponse.json({ error: "Admins and managers can only append historical learning entries." }, { status: 403 });
    const note = readNote(body);
    if (!note.taught && !note.homework && !note.privateFeedback) return NextResponse.json({ error: "Add a lesson note, homework, or private feedback." }, { status: 400 });
    const dateString = typeof body?.date === "string" ? body.date : "";
    if (isHistorical && dateString && !/^\d{4}-\d{2}-\d{2}$/.test(dateString)) return NextResponse.json({ error: "Enter a valid date." }, { status: 400 });
    const db = await getDb();
    const childId = new ObjectId(id);
    const kid = await db.collection<KidAccess>("kids").findOne({ _id: childId });
    if (!kid || !canReadKid(session, childId, kid.chapter)) return NextResponse.json({ error: "Child not found." }, { status: 404 });
    if (!isHistorical && !session.driveId) return NextResponse.json({ error: "Start a volunteer drive before adding notes." }, { status: 409 });
    const now = isHistorical && dateString ? new Date(`${dateString}T12:00:00.000Z`) : new Date();
    if (isHistorical && Number.isNaN(now.getTime())) return NextResponse.json({ error: "Enter a valid date." }, { status: 400 });
    if (isHistorical && now.getTime() > Date.now() + 24 * 60 * 60 * 1000) return NextResponse.json({ error: "Past history cannot have a future date." }, { status: 400 });
    const doc = {
      _id: new ObjectId(), childId, driveId: isHistorical ? null : session.driveId, chapter: kid.chapter,
      volunteerName: isHistorical ? "Before VidyaLog" : session.displayName, volunteerCodeId: session.codeId, userRole: session.role,
      ...note, createdAt: now, source: isHistorical ? "pre_vidyalog" : "session", dateKnown: !isHistorical || Boolean(dateString),
    };
    const duplicate = NextResponse.json({ error: "You already have session notes for this child today. Edit your latest entry instead." }, { status: 409 });
    if (!isHistorical) {
      const previous = await db.collection<Lesson>("lessons").findOne({ childId, driveId: session.driveId, volunteerCodeId: session.codeId, source: { $ne: "pre_vidyalog" } }, { projection: { _id: 1 } });
      if (previous) return duplicate;
    }
    try { await db.collection("lessons").insertOne(doc); }
    catch (error) {
      // The unique "one_note_per_drive" index catches two submits that race past the check above.
      if ((error as { code?: number }).code === 11000) return duplicate;
      throw error;
    }
    if (!isHistorical && session.driveId) await db.collection("drives").updateOne({ _id: session.driveId }, { $addToSet: { kidIds: childId }, $set: { updatedAt: now } });
    return NextResponse.json({ lesson: { id: doc._id.toString(), volunteerName: doc.volunteerName, taught: note.taught, homework: note.homework, createdAt: now.toISOString() } }, { status: 201 });
  } catch {
    return NextResponse.json({ error: "Could not save this session note." }, { status: 503 });
  }
}

export async function PATCH(request: Request, context: RouteContext<"/api/kids/[id]/lessons">) {
  try {
    const session = await getSession();
    if (session && ["admin", "manager"].includes(session.role)) return editLateEntry(session, request, context);
    if (!session || session.role !== "volunteer" || !session.driveId) return accessDenied(session, "Only an active volunteer can edit session notes.");
    const { id } = await context.params;
    if (!ObjectId.isValid(id)) return NextResponse.json({ error: "Child not found." }, { status: 404 });
    const body = await request.json().catch(() => null) as (NoteBody & { lessonId?: unknown }) | null;
    if (typeof body?.lessonId !== "string" || !ObjectId.isValid(body.lessonId)) return NextResponse.json({ error: "Choose a valid note to update." }, { status: 400 });
    const note = readNote(body);
    if (!note.taught && !note.homework && !note.privateFeedback) return NextResponse.json({ error: "Add a lesson note, homework, or private feedback." }, { status: 400 });
    const db = await getDb();
    const childId = new ObjectId(id);
    const kid = await db.collection<KidAccess>("kids").findOne({ _id: childId });
    if (!kid || !canReadKid(session, childId, kid.chapter)) return NextResponse.json({ error: "Child not found." }, { status: 404 });
    const collection = db.collection<Lesson>("lessons");
    const latest = await collection.findOne({ childId, driveId: session.driveId, volunteerCodeId: session.codeId, source: { $ne: "pre_vidyalog" } }, { sort: { createdAt: -1 } });
    const lessonId = new ObjectId(body.lessonId);
    if (!latest || !latest._id.equals(lessonId)) return NextResponse.json({ error: "Only your latest note from this drive can be edited." }, { status: 403 });
    const updatedAt = new Date();
    await collection.updateOne({ _id: lessonId, childId, driveId: session.driveId, volunteerCodeId: session.codeId }, { $set: { ...note, updatedAt }, $unset: { subject: "", progress: "" } });
    return NextResponse.json({ updated: true, updatedAt: updatedAt.toISOString() });
  } catch {
    return NextResponse.json({ error: "Could not update this session note." }, { status: 503 });
  }
}

type LateBody = NoteBody & { date?: unknown; volunteerCodeId?: unknown; volunteerName?: unknown };

/** Noon IST on that day, or now when the day is today, so the entry sorts sensibly in history. */
function lateEntryTime(driveDate: string, now: Date) {
  return driveDate === chapterDriveDate(now) ? now : new Date(`${driveDate}T12:00:00+05:30`);
}

/**
 * An admin or manager records a session the volunteer forgot to log. The note joins that day's drive and is
 * credited to the volunteer who taught; lateEntry records who added it.
 */
async function addLateEntry(session: SessionRecord, childId: ObjectId, body: LateBody) {
  const note = readNote(body);
  if (!note.taught && !note.homework && !note.privateFeedback && !note.subjects.length) return NextResponse.json({ error: "Add what was taught, homework, or a note." }, { status: 400 });
  const now = new Date();
  const driveDate = typeof body.date === "string" && /^\d{4}-\d{2}-\d{2}$/.test(body.date) ? body.date : "";
  if (!driveDate || Number.isNaN(Date.parse(driveDate))) return NextResponse.json({ error: "Choose the date of the session." }, { status: 400 });
  if (driveDate > chapterDriveDate(now)) return NextResponse.json({ error: "A missed session cannot be in the future." }, { status: 400 });

  const db = await getDb();
  const kid = await db.collection<KidAccess>("kids").findOne({ _id: childId });
  if (!kid || !canReadKid(session, childId, kid.chapter)) return NextResponse.json({ error: "Child not found." }, { status: 404 });

  // The teacher is either one of the chapter's volunteer codes or, for someone without a code, a typed name.
  let teacherName = "";
  let teacherCodeId: ObjectId | null = null;
  if (typeof body.volunteerCodeId === "string" && body.volunteerCodeId) {
    if (!ObjectId.isValid(body.volunteerCodeId)) return NextResponse.json({ error: "Choose a valid volunteer." }, { status: 400 });
    const code = await db.collection<AccessCode>("accessCodes").findOne({ _id: new ObjectId(body.volunteerCodeId), role: "volunteer", chapter: kid.chapter }, { projection: { displayName: 1 } });
    if (!code) return NextResponse.json({ error: "That volunteer is not in this child’s chapter." }, { status: 400 });
    teacherName = code.displayName;
    teacherCodeId = code._id;
  } else {
    teacherName = typeof body.volunteerName === "string" ? body.volunteerName.trim().slice(0, 80) : "";
    if (!teacherName) return NextResponse.json({ error: "Choose or type who taught this session." }, { status: 400 });
  }

  const createdAt = lateEntryTime(driveDate, now);
  const drives = db.collection("drives");
  const dailyDrive = {
    $setOnInsert: { _id: new ObjectId(), chapter: kid.chapter, driveDate, createdAt, status: "in_progress" },
    $addToSet: { kidIds: childId, volunteerNames: teacherName, ...(teacherCodeId ? { volunteerCodeIds: teacherCodeId } : {}) },
    $set: { updatedAt: now },
  };
  let drive;
  try {
    drive = await drives.findOneAndUpdate({ chapter: kid.chapter, driveDate }, dailyDrive, { upsert: true, returnDocument: "after", projection: { _id: 1 } });
  } catch (error) {
    if ((error as { code?: number }).code !== 11000) throw error;
    drive = await drives.findOneAndUpdate({ chapter: kid.chapter, driveDate }, dailyDrive, { returnDocument: "after", projection: { _id: 1 } });
  }
  const driveId = drive?._id as ObjectId | undefined;
  if (!driveId) throw new Error("Drive could not be found or created.");

  // A typed name has no code, so the coordinator's code stands in for the one-note-per-drive rule.
  const volunteerCodeId = teacherCodeId ?? session.codeId;
  const duplicate = NextResponse.json({ error: `${teacherName} already has a note for ${kid.name} on that day. Edit it instead.` }, { status: 409 });
  const lessons = db.collection<Lesson>("lessons");
  if (await lessons.findOne({ childId, driveId, volunteerCodeId, source: { $ne: "pre_vidyalog" } }, { projection: { _id: 1 } })) return duplicate;
  const doc = {
    _id: new ObjectId(), childId, driveId, chapter: kid.chapter, volunteerName: teacherName, volunteerCodeId, userRole: session.role,
    ...note, createdAt, source: "session" as const, dateKnown: true,
    lateEntry: { byCodeId: session.codeId, byName: session.displayName, byRole: session.role, at: now },
  };
  try { await lessons.insertOne(doc); }
  catch (error) {
    if ((error as { code?: number }).code === 11000) return duplicate;
    throw error;
  }
  return NextResponse.json({ lesson: { id: doc._id.toString(), volunteerName: teacherName, createdAt: createdAt.toISOString() } }, { status: 201 });
}

/** Admins and managers can correct the late entries they (or another coordinator) added. Volunteers' own notes stay theirs. */
async function editLateEntry(session: SessionRecord, request: Request, context: RouteContext<"/api/kids/[id]/lessons">) {
  const { id } = await context.params;
  if (!ObjectId.isValid(id)) return NextResponse.json({ error: "Child not found." }, { status: 404 });
  const body = await request.json().catch(() => null) as (NoteBody & { lessonId?: unknown }) | null;
  if (typeof body?.lessonId !== "string" || !ObjectId.isValid(body.lessonId)) return NextResponse.json({ error: "Choose a valid note to update." }, { status: 400 });
  const note = readNote(body);
  if (!note.taught && !note.homework && !note.privateFeedback && !note.subjects.length) return NextResponse.json({ error: "Add what was taught, homework, or a note." }, { status: 400 });
  const db = await getDb();
  const childId = new ObjectId(id);
  const kid = await db.collection<KidAccess>("kids").findOne({ _id: childId });
  if (!kid || !canReadKid(session, childId, kid.chapter)) return NextResponse.json({ error: "Child not found." }, { status: 404 });
  const updatedAt = new Date();
  const result = await db.collection<Lesson>("lessons").updateOne(
    { _id: new ObjectId(body.lessonId), childId, lateEntry: { $exists: true } },
    { $set: { ...note, updatedAt, lastEditedBy: { codeId: session.codeId, name: session.displayName, at: updatedAt } }, $unset: { subject: "", progress: "" } },
  );
  if (!result.matchedCount) return NextResponse.json({ error: "Only sessions added later by an admin or manager can be edited here." }, { status: 403 });
  return NextResponse.json({ updated: true, updatedAt: updatedAt.toISOString() });
}
