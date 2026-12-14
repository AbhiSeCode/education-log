import "server-only";
import type { Db, Document, ObjectId, UpdateFilter } from "mongodb";
import type { AccessCode, SessionRecord } from "@/lib/auth";

export const MAX_VOLUNTEER_KIDS = 5;

/** Active volunteer codes (other than `exceptId`) that currently hold any of these children. */
export function activeHolders(db: Db, kidIds: ObjectId[], now: Date, exceptId?: ObjectId) {
  return db.collection<AccessCode>("accessCodes").find({
    role: "volunteer", kidIds: { $in: kidIds }, expiresAt: { $gt: now }, revokedAt: { $exists: false },
    ...(exceptId ? { _id: { $ne: exceptId } } : {}),
  }, { projection: { _id: 1, displayName: 1, kidIds: 1 } }).toArray();
}

/**
 * Takes these children off every other active volunteer code, so they can be given to another volunteer
 * without issuing new codes. Signed-in sessions are updated too, because a session keeps its own copy of
 * the assignment from sign-in. Returns the names of the volunteers the children were taken from.
 */
export async function releaseFromOtherCodes(db: Db, kidIds: ObjectId[], now: Date, exceptId?: ObjectId) {
  if (!kidIds.length) return [];
  const holders = await activeHolders(db, kidIds, now, exceptId);
  if (!holders.length) return [];
  const holderIds = holders.map((code) => code._id);
  // Cast: the driver types cannot express $pull with $in on an ObjectId array.
  const pull = { $pull: { kidIds: { $in: kidIds } } } as unknown as UpdateFilter<Document>;
  await db.collection("accessCodes").updateMany({ _id: { $in: holderIds } }, pull);
  await db.collection("sessions").updateMany({ codeId: { $in: holderIds } }, pull);
  return holders.map((code) => code.displayName);
}

/** Replaces the children on one volunteer code and on its signed-in sessions, keeping the same code. */
export async function setCodeKids(db: Db, code: Pick<AccessCode, "_id">, kidIds: ObjectId[], now: Date) {
  await db.collection<AccessCode>("accessCodes").updateOne({ _id: code._id }, { $set: { kidIds, updatedAt: now } });
  const sessions = db.collection<SessionRecord>("sessions");
  await sessions.updateMany({ codeId: code._id }, { $set: { kidIds } });
  // The day's drive keeps a record of every child assigned during it.
  const driveIds = (await sessions.distinct("driveId", { codeId: code._id, driveId: { $ne: null } })).filter((driveId): driveId is ObjectId => Boolean(driveId));
  if (driveIds.length && kidIds.length) {
    await db.collection("drives").updateMany({ _id: { $in: driveIds } }, { $addToSet: { assignedKidIds: { $each: kidIds } }, $set: { updatedAt: now } });
  }
}
