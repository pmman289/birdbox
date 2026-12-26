import type { RowDataPacket } from "mysql2/promise";
import type { MySqlExecutor } from "./mysql-session.js";
import { logger } from "./logger.js";
import { codedError, type BirdboxError } from "./errors.js";

interface TableMetadataRow extends RowDataPacket {
  ENGINE: unknown;
  TABLE_COLLATION: unknown;
}

interface ColumnMetadataRow extends RowDataPacket {
  COLUMN_NAME: string;
  COLUMN_TYPE: unknown;
  IS_NULLABLE: unknown;
  COLUMN_DEFAULT: unknown;
  EXTRA: unknown;
  CHARACTER_SET_NAME: unknown;
  COLLATION_NAME: unknown;
  ORDINAL_POSITION: unknown;
}

interface IndexMetadataRow extends RowDataPacket {
  INDEX_NAME: string;
  NON_UNIQUE: unknown;
  SEQ_IN_INDEX: unknown;
  COLUMN_NAME: string;
  SUB_PART: unknown;
  INDEX_TYPE: unknown;
}

export interface MySqlTableMetadata {
  tables?: TableMetadataRow[];
  columns?: ColumnMetadataRow[];
  indexes?: IndexMetadataRow[];
}

interface MigrationRow extends RowDataPacket {
  version: unknown;
  name: unknown;
}

interface SchemaColumnContract {
  name: string;
  type: string;
  nullable: boolean;
  defaultValue: string | null;
  extra: string;
  characterSet: string | null;
  collation: string | null;
}

interface SchemaIndexContract {
  name: string;
  type: string;
  columns: string[];
}

interface SchemaTableContract {
  engine: string;
  collation: string;
  columns: SchemaColumnContract[];
  uniqueIndexes: SchemaIndexContract[];
}

const SCHEMA_MIGRATIONS = [
  {
    version: 1,
    name: "initial_state_store",
    tables: ["birdbox_state"],
    statements: [
      `
        CREATE TABLE IF NOT EXISTS birdbox_state (
          state_key VARCHAR(64) NOT NULL PRIMARY KEY,
          revision BIGINT UNSIGNED NOT NULL DEFAULT 1,
          document JSON NOT NULL,
          created_at TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
          updated_at TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
      `,
    ],
  },
  {
    version: 2,
    name: "persistent_audit_events",
    tables: ["birdbox_audit_events"],
    statements: [
      `
        CREATE TABLE IF NOT EXISTS birdbox_audit_events (
          id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
          occurred_at TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
          request_id VARCHAR(64) NOT NULL,
          actor VARCHAR(16) NOT NULL,
          method VARCHAR(16) NOT NULL,
          path VARCHAR(255) NOT NULL,
          status SMALLINT UNSIGNED NOT NULL,
          outcome VARCHAR(16) NOT NULL,
          remote_address VARCHAR(128) NULL,
          user_agent VARCHAR(512) NULL,
          detail JSON NULL,
          INDEX idx_birdbox_audit_events_occurred_at (occurred_at),
          INDEX idx_birdbox_audit_events_path (path)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
      `,
    ],
  },
];

export const CURRENT_SCHEMA_VERSION = SCHEMA_MIGRATIONS.length;

const MYSQL_TABLE_CONTRACTS: Record<string, SchemaTableContract> = {
  birdbox_schema_migrations: {
    engine: "innodb",
    collation: "utf8mb4_unicode_ci",
    columns: [
      { name: "version", type: "int unsigned", nullable: false, defaultValue: null, extra: "", characterSet: null, collation: null },
      { name: "name", type: "varchar(128)", nullable: false, defaultValue: null, extra: "", characterSet: "utf8mb4", collation: "utf8mb4_unicode_ci" },
      { name: "applied_at", type: "timestamp(3)", nullable: false, defaultValue: "current_timestamp(3)", extra: "", characterSet: null, collation: null },
    ],
    uniqueIndexes: [
      { name: "PRIMARY", type: "btree", columns: ["version"] },
    ],
  },
  birdbox_state: {
    engine: "innodb",
    collation: "utf8mb4_unicode_ci",
    columns: [
      { name: "state_key", type: "varchar(64)", nullable: false, defaultValue: null, extra: "", characterSet: "utf8mb4", collation: "utf8mb4_unicode_ci" },
      { name: "revision", type: "bigint unsigned", nullable: false, defaultValue: "1", extra: "", characterSet: null, collation: null },
      { name: "document", type: "json", nullable: false, defaultValue: null, extra: "", characterSet: null, collation: null },
      { name: "created_at", type: "timestamp(3)", nullable: false, defaultValue: "current_timestamp(3)", extra: "", characterSet: null, collation: null },
      { name: "updated_at", type: "timestamp(3)", nullable: false, defaultValue: "current_timestamp(3)", extra: "on update current_timestamp(3)", characterSet: null, collation: null },
    ],
    uniqueIndexes: [
      { name: "PRIMARY", type: "btree", columns: ["state_key"] },
    ],
  },
  birdbox_audit_events: {
    engine: "innodb",
    collation: "utf8mb4_unicode_ci",
    columns: [
      { name: "id", type: "bigint unsigned", nullable: false, defaultValue: null, extra: "auto_increment", characterSet: null, collation: null },
      { name: "occurred_at", type: "timestamp(3)", nullable: false, defaultValue: "current_timestamp(3)", extra: "", characterSet: null, collation: null },
      { name: "request_id", type: "varchar(64)", nullable: false, defaultValue: null, extra: "", characterSet: "utf8mb4", collation: "utf8mb4_unicode_ci" },
      { name: "actor", type: "varchar(16)", nullable: false, defaultValue: null, extra: "", characterSet: "utf8mb4", collation: "utf8mb4_unicode_ci" },
      { name: "method", type: "varchar(16)", nullable: false, defaultValue: null, extra: "", characterSet: "utf8mb4", collation: "utf8mb4_unicode_ci" },
      { name: "path", type: "varchar(255)", nullable: false, defaultValue: null, extra: "", characterSet: "utf8mb4", collation: "utf8mb4_unicode_ci" },
      { name: "status", type: "smallint unsigned", nullable: false, defaultValue: null, extra: "", characterSet: null, collation: null },
      { name: "outcome", type: "varchar(16)", nullable: false, defaultValue: null, extra: "", characterSet: "utf8mb4", collation: "utf8mb4_unicode_ci" },
      { name: "remote_address", type: "varchar(128)", nullable: true, defaultValue: null, extra: "", characterSet: "utf8mb4", collation: "utf8mb4_unicode_ci" },
      { name: "user_agent", type: "varchar(512)", nullable: true, defaultValue: null, extra: "", characterSet: "utf8mb4", collation: "utf8mb4_unicode_ci" },
      { name: "detail", type: "json", nullable: true, defaultValue: null, extra: "", characterSet: null, collation: null },
    ],
    uniqueIndexes: [
      { name: "PRIMARY", type: "btree", columns: ["id"] },
    ],
  },
};

function normalizedMetadataValue(value: unknown): string | null {
  if (value === null) return null;
  return String(value).trim().replace(/\s+/g, " ").toLowerCase();
}

function normalizedColumnExtra(value: unknown): string | null {
  const normalized = normalizedMetadataValue(value);
  if (normalized === null) return null;
  return normalized.replace(/\bdefault_generated\b/g, "").trim().replace(/\s+/g, " ");
}

function invalidSchema(tableName: string, detail: string): BirdboxError {
  return codedError(500, "DATABASE_SCHEMA_INVALID", `${tableName} 的数据库结构不兼容：${detail}`);
}

export function validateMySqlTableContract(tableName: string, metadata: MySqlTableMetadata): void {
  const contract = MYSQL_TABLE_CONTRACTS[tableName];
  if (!contract) throw new Error(`未知的 MySQL 表契约：${tableName}`);

  const tables = metadata?.tables ?? [];
  if (tables.length !== 1) throw invalidSchema(tableName, tables.length ? "表定义重复" : "表不存在");
  const table = tables[0];
  if (!table) throw invalidSchema(tableName, "表不存在");
  if (normalizedMetadataValue(table.ENGINE) !== contract.engine) {
    throw invalidSchema(tableName, "存储引擎必须为 InnoDB");
  }
  if (normalizedMetadataValue(table.TABLE_COLLATION) !== contract.collation) {
    throw invalidSchema(tableName, `表排序规则必须为 ${contract.collation}`);
  }

  const columns = [...(metadata?.columns ?? [])].sort(
    (left, right) => Number(left.ORDINAL_POSITION) - Number(right.ORDINAL_POSITION),
  );
  if (columns.length !== contract.columns.length) {
    throw invalidSchema(tableName, "列集合与当前程序不匹配");
  }
  for (let index = 0; index < contract.columns.length; index += 1) {
    const expected = contract.columns[index];
    const actual = columns[index];
    if (!expected || !actual) throw invalidSchema(tableName, "列集合与当前程序不匹配");
    if (actual.COLUMN_NAME !== expected.name || Number(actual.ORDINAL_POSITION) !== index + 1) {
      throw invalidSchema(tableName, `第 ${index + 1} 列必须为 ${expected.name}`);
    }
    if (normalizedMetadataValue(actual.COLUMN_TYPE) !== expected.type) {
      throw invalidSchema(tableName, `${expected.name} 的类型必须为 ${expected.type}`);
    }
    if (String(actual.IS_NULLABLE).toUpperCase() !== (expected.nullable ? "YES" : "NO")) {
      throw invalidSchema(tableName, `${expected.name} 的 NULL 约束不兼容`);
    }
    if (normalizedMetadataValue(actual.COLUMN_DEFAULT) !== expected.defaultValue) {
      throw invalidSchema(tableName, `${expected.name} 的默认值不兼容`);
    }
    if (normalizedColumnExtra(actual.EXTRA) !== expected.extra) {
      throw invalidSchema(tableName, `${expected.name} 的自动更新或生成属性不兼容`);
    }
    if (normalizedMetadataValue(actual.CHARACTER_SET_NAME) !== expected.characterSet) {
      throw invalidSchema(tableName, `${expected.name} 的字符集不兼容`);
    }
    if (normalizedMetadataValue(actual.COLLATION_NAME) !== expected.collation) {
      throw invalidSchema(tableName, `${expected.name} 的排序规则不兼容`);
    }
  }

  const uniqueIndexes = new Map<string, IndexMetadataRow[]>();
  for (const index of metadata?.indexes ?? []) {
    if (Number(index.NON_UNIQUE) !== 0) continue;
    const rows = uniqueIndexes.get(index.INDEX_NAME) ?? [];
    rows.push(index);
    uniqueIndexes.set(index.INDEX_NAME, rows);
  }
  if (uniqueIndexes.size !== contract.uniqueIndexes.length) {
    throw invalidSchema(tableName, "唯一索引集合与当前程序不匹配");
  }
  for (const expected of contract.uniqueIndexes) {
    const rows = uniqueIndexes.get(expected.name);
    if (!rows || rows.length !== expected.columns.length) {
      throw invalidSchema(tableName, `${expected.name} 索引定义不兼容`);
    }
    rows.sort((left, right) => Number(left.SEQ_IN_INDEX) - Number(right.SEQ_IN_INDEX));
    for (let index = 0; index < rows.length; index += 1) {
      const actual = rows[index];
      if (!actual) throw invalidSchema(tableName, `${expected.name} 索引列或顺序不兼容`);
      if (
        Number(actual.SEQ_IN_INDEX) !== index + 1
        || actual.COLUMN_NAME !== expected.columns[index]
        || actual.SUB_PART !== null
        || normalizedMetadataValue(actual.INDEX_TYPE) !== expected.type
      ) {
        throw invalidSchema(tableName, `${expected.name} 索引列或顺序不兼容`);
      }
    }
  }
}

async function verifyTable(connection: MySqlExecutor, tableName: string): Promise<void> {
  const [tables] = await connection.execute<TableMetadataRow[]>(
    `
      SELECT ENGINE, TABLE_COLLATION
      FROM information_schema.TABLES
      WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ?
    `,
    [tableName],
  );
  const [columns] = await connection.execute<ColumnMetadataRow[]>(
    `
      SELECT
        COLUMN_NAME,
        COLUMN_TYPE,
        IS_NULLABLE,
        COLUMN_DEFAULT,
        EXTRA,
        CHARACTER_SET_NAME,
        COLLATION_NAME,
        ORDINAL_POSITION
      FROM information_schema.COLUMNS
      WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ?
      ORDER BY ORDINAL_POSITION
    `,
    [tableName],
  );
  const [indexes] = await connection.execute<IndexMetadataRow[]>(
    `
      SELECT INDEX_NAME, NON_UNIQUE, SEQ_IN_INDEX, COLUMN_NAME, SUB_PART, INDEX_TYPE
      FROM information_schema.STATISTICS
      WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ?
      ORDER BY INDEX_NAME, SEQ_IN_INDEX
    `,
    [tableName],
  );
  validateMySqlTableContract(tableName, { tables, columns, indexes });
}

/** Use the MySQL session holding the migration lock for all DDL and checks.
 * A broken connection then stops the migration as it releases the lock. */
export async function migrateMySqlSchema(connection: MySqlExecutor): Promise<void> {
  await connection.query(`
    CREATE TABLE IF NOT EXISTS birdbox_schema_migrations (
      version INT UNSIGNED NOT NULL PRIMARY KEY,
      name VARCHAR(128) NOT NULL,
      applied_at TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  `);
  await verifyTable(connection, "birdbox_schema_migrations");

  const [appliedRows] = await connection.query<MigrationRow[]>("SELECT version, name FROM birdbox_schema_migrations ORDER BY version");
  const migrationsByVersion = new Map(SCHEMA_MIGRATIONS.map((migration) => [migration.version, migration]));
  const applied = new Set<number>();
  for (const row of appliedRows) {
    const version = Number(row.version);
    if (!Number.isSafeInteger(version) || version < 1) {
      throw invalidSchema("birdbox_schema_migrations", "包含无效的迁移版本");
    }
    if (version > CURRENT_SCHEMA_VERSION) {
      throw codedError(409, "DATABASE_SCHEMA_TOO_NEW", "数据库由更新版本的 Birdbox 初始化，当前版本拒绝继续运行");
    }
    if (version !== applied.size + 1) {
      throw invalidSchema("birdbox_schema_migrations", "迁移记录重复或不连续，拒绝自动补写");
    }
    const expected = migrationsByVersion.get(version);
    if (!expected || String(row.name) !== expected.name) {
      throw invalidSchema("birdbox_schema_migrations", `迁移 ${version} 与当前程序不匹配`);
    }
    applied.add(version);
  }

  for (const migration of SCHEMA_MIGRATIONS) {
    if (!applied.has(migration.version)) {
      for (const statement of migration.statements) await connection.query(statement);
    }
    for (const tableName of migration.tables) await verifyTable(connection, tableName);
    if (applied.has(migration.version)) continue;
    await connection.execute(
      "INSERT INTO birdbox_schema_migrations (version, name) VALUES (?, ?)",
      [migration.version, migration.name],
    );
    logger.info("数据库迁移已完成", { version: migration.version, migration: migration.name });
  }
}
