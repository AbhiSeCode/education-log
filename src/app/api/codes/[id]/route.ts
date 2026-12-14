import { NextResponse } from "next/server";
import { ObjectId } from "mongodb";
import { accessDenied, getSession, type AccessCode } from "@/lib/auth";
import { getDb } from "@/lib/db";
import { MAX_VOLUNTEER_KIDS, releaseFromOtherCodes, setCodeKids } from "@/lib/assignments";

/**
 * Changes which children an active volunteer code teaches, keeping the same code and sign-in.
 * Children picked here that are with another active volunteer are moved off that volunteer's list.
 */
export async function PATCH(request: Request, context: RouteContext<"/api/codes/[id]">) {
  try {
    const session = await getSession();
    if (!session || !["admin", "manager"].includes(session.role)) return accessDenied(session, "Only admins and managers can change assignments.");
    const { id } = await context.params;
    if (!ObjectId.isValid(id)) return NextResponse.json({ error: "Invalid code record." }, { status: 400 });
    const body = await request.json().catch(() => null) as { kidIds?: unknown } | null;
    const rawKidIds = Array.isArray(body?.kidIds) ? body.kidIds : null;
    if (!rawKidIds || rawKidIds.length > MAX_VOLUNTEER_KIDS) return NextResponse.json({ error: `A volunteer can have up to ${MAX_VOLUNTEER_KIDS} children.` }, { status: 400 });
    if (rawKidIds.some((value) => typeof value !== "string" || !ObjectId.isValid(value)) || new Set(rawKidIds).size !== rawKidIds.length) {
      return NextResponse.json({ error: "One or more child selections are invalid." }, { status: 400 });
    }
    const kidIds = (rawKidIds as string[]).map((value) => new ObjectId(value));

    const db = await getDb();
    const now = new Date();
    const code = await db.collection<AccessCode>("accessCodes").findOne({ _id: new ObjectId(id) });
    if (!code || (session.role === "manager" && code.chapter !== session.chapter)) return NextResponse.json({ error: "Code record not found." }, { status: 404 });
    if (code.role !== "volunteer") return NextResponse.json({ error: "Only volunteer codes have assigned children." }, { status: 400 });
    if (code.revokedAt || (code.expiresAt && code.expiresAt <= now)) return NextResponse.json({ error: "This code has ended. Create a new code instead." }, { status: 409 });
    if (kidIds.length) {
      const matched = await db.collection("kids").countDocuments({ _id: { $in: kidIds }, chapter: code.chapter });
      if (matched !== kidIds.length) return NextResponse.json({ error: "One or more children are outside this chapter." }, { status: 400 });
    }

    const movedFrom = await releaseFromOtherCodes(db, kidIds, now, code._id);
    await setCodeKids(db, code, kidIds, now);
    return NextResponse.json({ kidIds: kidIds.map(String), movedFrom });
  } catch (error) {
    console.error("Assignment change failed", error);
    return NextResponse.json({ error: "Could not change this volunteer’s children." }, { status: 503 });
  }
}

export async function DELETE(_request: Request, context: RouteContext<"/api/codes/[id]">) {
  try {
    const session = await getSession();
    if (!session || !["admin", "manager"].includes(session.role)) return accessDenied(session, "Not authorized.");
    const { id } = await context.params;
    if (!ObjectId.isValid(id)) return NextResponse.json({ error: "Invalid code record." }, { status: 400 });
    const db = await getDb();
    const code = await db.collection<AccessCode>("accessCodes").findOne({ _id: new ObjectId(id) });
    if (!code || code.role === "admin") return NextResponse.json({ error: "Code record not found." }, { status: 404 });
    if (session.role === "manager" && (code.chapter !== session.chapter || code.role === "manager")) return NextResponse.json({ error: "Only an admin can revoke manager codes." }, { status: 403 });
    await db.collection("accessCodes").updateOne({ _id: code._id, revokedAt: { $exists: false } }, { $set: { revokedAt: new Date() } });
    await db.collection("sessions").updateMany({ codeId: code._id }, { $set: { expiresAt: new Date() } });
    return NextResponse.json({ ok: true });
  } catch {
    return NextResponse.json({ error: "Could not revoke this code." }, { status: 503 });
  }
}
