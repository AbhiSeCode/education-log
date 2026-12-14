import "server-only";
import { Db, MongoClient } from "mongodb";
import { attachDatabasePool } from "@vercel/functions";

const uri = process.env.MONGODB_URI;
const dbName = process.env.MONGODB_DB ?? "seekho_saathi";

declare global {
  var mongoClientPromise: Promise<MongoClient> | undefined;
  var mongoIndexesPromise: Promise<void> | undefined;
}

export async function getDb(): Promise<Db> {
  if (!uri) throw new Error("MONGODB_URI is not configured");
  if (!global.mongoClientPromise) {
    const client = new MongoClient(uri, {
      appName: "VidyaLog",
      // Drop idle sockets rather than reusing one that went stale while the function was paused,
      // and fail fast instead of waiting the default 30 s when Atlas cannot be reached.
      maxIdleTimeMS: 60_000,
      serverSelectionTimeoutMS: 8_000,
    });
    // On Vercel, closes idle connections before the function is suspended, so a resumed function
    // does not hang on a dead connection. Does nothing outside Vercel.
    attachDatabasePool(client);
    global.mongoClientPromise = client.connect().catch((error) => {
      global.mongoClientPromise = undefined;
      throw error;
    });
  }
  return (await global.mongoClientPromise).db(dbName);
}

// Bump when the index list below changes, so the next cold start creates the new ones.
const INDEX_VERSION = 2;

async function createIndexes() {
  const db = await getDb();
  // Indexes only need creating once per database. A marker document saves a cold start from sending
  // fifteen index commands alongside the first sign-in.
  const meta = db.collection<{ _id: string; version: number }>("meta");
  const marker = await meta.findOne({ _id: "indexes" });
  if (marker && marker.version >= INDEX_VERSION) return;
  await Promise.all([
    db.collection("accessCodes").createIndex({ codeHash: 1 }, { unique: true }),
    db.collection("accessCodes").createIndex({ role: 1, chapter: 1, createdAt: -1 }),
    db.collection("sessions").createIndex({ tokenHash: 1 }, { unique: true }),
    db.collection("sessions").createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0, partialFilterExpression: { expiresAt: { $type: "date" } } }),
    db.collection("kids").createIndex({ chapter: 1, name: 1 }),
    db.collection("kidPhotos").createIndex({ kidId: 1 }, { unique: true }),
    db.collection("drives").createIndex({ chapter: 1, createdAt: -1 }),
    db.collection("drives").createIndex({ chapter: 1, driveDate: 1 }, { unique: true, partialFilterExpression: { driveDate: { $type: "string" } } }),
    db.collection("lessons").createIndex({ childId: 1, createdAt: -1 }),
    db.collection("authAttempts").createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 }),
    db.collection("authAttempts").createIndex({ ipHash: 1, createdAt: -1 }),
    db.collection("stationery").createIndex({ chapter: 1, nameKey: 1 }, { unique: true }),
    db.collection("chapters").createIndex({ nameKey: 1 }, { unique: true }),
    db.collection("chapters").createIndex({ name: 1 }),
  ]);
  // One session note per child, drive, and volunteer code. Older data may already hold duplicates,
  // so a failure here is logged rather than blocking sign-in; the route still checks before inserting.
  const uniqueNotes = await db.collection("lessons")
    .createIndex({ childId: 1, driveId: 1, volunteerCodeId: 1 }, { unique: true, name: "one_note_per_drive", partialFilterExpression: { source: "session" } })
    .then(() => true, (error) => { console.error("Could not create the one-note-per-drive index", error); return false; });
  // Without the unique index, keep retrying on later cold starts instead of marking setup done.
  if (uniqueNotes) await meta.updateOne({ _id: "indexes" }, { $set: { version: INDEX_VERSION, updatedAt: new Date() } }, { upsert: true });
}

/** Creates indexes once per server process instead of on every request. */
export function ensureIndexes() {
  global.mongoIndexesPromise ??= createIndexes().catch((error) => {
    global.mongoIndexesPromise = undefined;
    throw error;
  });
  return global.mongoIndexesPromise;
}
