import type Database from "better-sqlite3";
import { pathToFileURL } from "node:url";
import { createDatabaseClient, getDatabasePath } from "./client.js";

export interface VacuumResult {
  databasePath: string;
  bytesBefore: number;
  bytesAfter: number;
}

// Rewrites the database file without its free pages. Migrations that rebuild
// large tables leave the old pages on the freelist, and SQLite cannot VACUUM
// inside the migration transaction.
export function vacuumDatabase(databasePath = getDatabasePath()): VacuumResult {
  const client = createDatabaseClient(databasePath);

  try {
    const bytesBefore = databaseBytes(client.sqlite);
    client.sqlite.exec("VACUUM");
    // In WAL mode VACUUM writes the new pages to the WAL; the checkpoint
    // copies them back and truncates the main file.
    client.sqlite.pragma("wal_checkpoint(TRUNCATE)");
    return {
      databasePath,
      bytesBefore,
      bytesAfter: databaseBytes(client.sqlite),
    };
  } finally {
    client.close();
  }
}

function databaseBytes(sqlite: Database.Database) {
  const pageSize = sqlite.pragma("page_size", { simple: true }) as number;
  const pageCount = sqlite.pragma("page_count", { simple: true }) as number;
  return pageSize * pageCount;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  console.log(JSON.stringify(vacuumDatabase(), null, 2));
}
