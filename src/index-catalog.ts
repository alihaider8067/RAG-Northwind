import "./env.js";
import { deleteStaleEmbeddings, syncAllDatabaseEmbeddings } from "./catalog-index.js";
import { pool } from "./tools.js";

try {
  const db = await pool.connect();
  try {
    await db.query("BEGIN");
    const counts = await syncAllDatabaseEmbeddings(db);
    const deleted = await deleteStaleEmbeddings(db);
    await db.query("COMMIT");
    console.log("Indexed Northwind database records:", counts);
    console.log(`Removed ${deleted} stale embedding rows.`);
  } catch (error) {
    await db.query("ROLLBACK");
    throw error;
  } finally {
    db.release();
  }
} finally {
  await pool.end();
}
