import test from "node:test";
import assert from "node:assert/strict";

import { MySqlDatabase, validateMySqlTableContract } from "../src/database.js";

function column(
  name,
  type,
  position,
  {
    nullable = "NO",
    defaultValue = null,
    extra = "",
    characterSet = null,
    collation = null,
  } = {},
) {
  return {
    COLUMN_NAME: name,
    COLUMN_TYPE: type,
    IS_NULLABLE: nullable,
    COLUMN_DEFAULT: defaultValue,
    EXTRA: extra,
    CHARACTER_SET_NAME: characterSet,
    COLLATION_NAME: collation,
    ORDINAL_POSITION: position,
  };
}

function primaryKey(columnName) {
  return {
    INDEX_NAME: "PRIMARY",
    NON_UNIQUE: 0,
    SEQ_IN_INDEX: 1,
    COLUMN_NAME: columnName,
    SUB_PART: null,
    INDEX_TYPE: "BTREE",
  };
}

function stateTableMetadata() {
  return {
    tables: [{ ENGINE: "InnoDB", TABLE_COLLATION: "utf8mb4_unicode_ci" }],
    columns: [
      column("state_key", "varchar(64)", 1, { characterSet: "utf8mb4", collation: "utf8mb4_unicode_ci" }),
      column("revision", "bigint unsigned", 2, { defaultValue: "1" }),
      column("document", "json", 3),
      column("created_at", "timestamp(3)", 4, {
        defaultValue: "CURRENT_TIMESTAMP(3)",
        extra: "DEFAULT_GENERATED",
      }),
      column("updated_at", "timestamp(3)", 5, {
        defaultValue: "CURRENT_TIMESTAMP(3)",
        extra: "DEFAULT_GENERATED on update CURRENT_TIMESTAMP(3)",
      }),
    ],
    indexes: [primaryKey("state_key")],
  };
}

function migrationTableMetadata() {
  return {
    tables: [{ ENGINE: "InnoDB", TABLE_COLLATION: "utf8mb4_unicode_ci" }],
    columns: [
      column("version", "int unsigned", 1),
      column("name", "varchar(128)", 2, { characterSet: "utf8mb4", collation: "utf8mb4_unicode_ci" }),
      column("applied_at", "timestamp(3)", 3, {
        defaultValue: "CURRENT_TIMESTAMP(3)",
        extra: "DEFAULT_GENERATED",
      }),
    ],
    indexes: [primaryKey("version")],
  };
}

function auditTableMetadata() {
  return {
    tables: [{ ENGINE: "InnoDB", TABLE_COLLATION: "utf8mb4_unicode_ci" }],
    columns: [
      column("id", "bigint unsigned", 1, { extra: "auto_increment" }),
      column("occurred_at", "timestamp(3)", 2, { defaultValue: "CURRENT_TIMESTAMP(3)", extra: "DEFAULT_GENERATED" }),
      column("request_id", "varchar(64)", 3, { characterSet: "utf8mb4", collation: "utf8mb4_unicode_ci" }),
      column("actor", "varchar(16)", 4, { characterSet: "utf8mb4", collation: "utf8mb4_unicode_ci" }),
      column("method", "varchar(16)", 5, { characterSet: "utf8mb4", collation: "utf8mb4_unicode_ci" }),
      column("path", "varchar(255)", 6, { characterSet: "utf8mb4", collation: "utf8mb4_unicode_ci" }),
      column("status", "smallint unsigned", 7),
      column("outcome", "varchar(16)", 8, { characterSet: "utf8mb4", collation: "utf8mb4_unicode_ci" }),
      column("remote_address", "varchar(128)", 9, { nullable: "YES", characterSet: "utf8mb4", collation: "utf8mb4_unicode_ci" }),
      column("user_agent", "varchar(512)", 10, { nullable: "YES", characterSet: "utf8mb4", collation: "utf8mb4_unicode_ci" }),
      column("detail", "json", 11, { nullable: "YES" }),
    ],
    indexes: [primaryKey("id")],
  };
}

function assertInvalid(tableName, metadata) {
  assert.throws(
    () => validateMySqlTableContract(tableName, metadata),
    (error) => error.code === "DATABASE_SCHEMA_INVALID" && error.status === 500,
  );
}

test("accepts the exact state and migration table contracts reported by MySQL", () => {
  assert.doesNotThrow(() => validateMySqlTableContract("birdbox_state", stateTableMetadata()));
  assert.doesNotThrow(() => validateMySqlTableContract("birdbox_schema_migrations", migrationTableMetadata()));
  assert.doesNotThrow(() => validateMySqlTableContract("birdbox_audit_events", auditTableMetadata()));
});

test("rejects unsafe state table engine, columns, defaults, and update behavior", () => {
  const wrongEngine = stateTableMetadata();
  wrongEngine.tables[0].ENGINE = "MyISAM";
  assertInvalid("birdbox_state", wrongEngine);

  const nullableDocument = stateTableMetadata();
  nullableDocument.columns[2].IS_NULLABLE = "YES";
  assertInvalid("birdbox_state", nullableDocument);

  const wrongRevisionDefault = stateTableMetadata();
  wrongRevisionDefault.columns[1].COLUMN_DEFAULT = "0";
  assertInvalid("birdbox_state", wrongRevisionDefault);

  const missingTimestampUpdate = stateTableMetadata();
  missingTimestampUpdate.columns[4].EXTRA = "DEFAULT_GENERATED";
  assertInvalid("birdbox_state", missingTimestampUpdate);

  const unexpectedColumn = stateTableMetadata();
  unexpectedColumn.columns.push(column("unmanaged", "varchar(10)", 6, { nullable: "YES" }));
  assertInvalid("birdbox_state", unexpectedColumn);
});

test("rejects incompatible primary keys and additional unique constraints", () => {
  const wrongPrimaryKey = stateTableMetadata();
  wrongPrimaryKey.indexes[0].COLUMN_NAME = "revision";
  assertInvalid("birdbox_state", wrongPrimaryKey);

  const prefixedPrimaryKey = stateTableMetadata();
  prefixedPrimaryKey.indexes[0].SUB_PART = 32;
  assertInvalid("birdbox_state", prefixedPrimaryKey);

  const additionalUniqueIndex = stateTableMetadata();
  additionalUniqueIndex.indexes.push({
    ...primaryKey("revision"),
    INDEX_NAME: "unique_revision",
  });
  assertInvalid("birdbox_state", additionalUniqueIndex);

  const wrongMigrationPrimaryKey = migrationTableMetadata();
  wrongMigrationPrimaryKey.indexes[0].COLUMN_NAME = "name";
  assertInvalid("birdbox_schema_migrations", wrongMigrationPrimaryKey);
});

test("rejects migration-table contract drift before migration rows are trusted", () => {
  const nullableMigrationName = migrationTableMetadata();
  nullableMigrationName.columns[1].IS_NULLABLE = "YES";
  assertInvalid("birdbox_schema_migrations", nullableMigrationName);

  const wrongAppliedAtDefault = migrationTableMetadata();
  wrongAppliedAtDefault.columns[2].COLUMN_DEFAULT = null;
  assertInvalid("birdbox_schema_migrations", wrongAppliedAtDefault);

  const wrongCollation = migrationTableMetadata();
  wrongCollation.tables[0].TABLE_COLLATION = "utf8mb4_0900_ai_ci";
  assertInvalid("birdbox_schema_migrations", wrongCollation);
});

test("migrations validate and record DDL on the session holding the named lock", async t => {
  const database = new MySqlDatabase({});
  t.after(() => database.close());
  const tables = {
    birdbox_schema_migrations: migrationTableMetadata(),
    birdbox_state: stateTableMetadata(),
    birdbox_audit_events: auditTableMetadata(),
  };
  const applied = [];
  const calls = [];
  let borrowed = 0;
  let locked = false;
  t.mock.method(database.pool, "query", () => assert.fail("schema escaped its session"));
  t.mock.method(database.pool, "execute", () => assert.fail("validation escaped its session"));
  t.mock.method(database.pool, "getConnection", async () => {
    if (++borrowed === 1) return { release() {} }; // Startup readiness.
    return {
      async query(sql) {
        assert.ok(locked);
        if (sql.startsWith("SELECT version")) return [applied];
        calls.push("create:" + sql.match(/CREATE TABLE IF NOT EXISTS (\w+)/)[1]);
        return [[]];
      },
      async execute(sql, values) {
        if (sql.includes("GET_LOCK")) {
          assert.equal(locked, false);
          locked = true;
          calls.push("lock");
          return [[{ acquired: 1 }]];
        }
        assert.ok(locked);
        if (sql.includes("RELEASE_LOCK")) {
          locked = false;
          calls.push("unlock");
          return [[{ released: 1 }]];
        }
        if (sql.startsWith("INSERT INTO birdbox_schema_migrations")) {
          applied.push({ version: values[0], name: values[1] });
          calls.push("record:" + values[0]);
          return [[]];
        }
        const table = values[0];
        if (sql.includes("information_schema.TABLES")) return [tables[table].tables];
        if (sql.includes("information_schema.COLUMNS")) return [tables[table].columns];
        assert.match(sql, /information_schema.STATISTICS/);
        calls.push("verify:" + table);
        return [tables[table].indexes];
      },
      release() { assert.equal(locked, false); },
      destroy() { assert.fail("unexpected discard"); },
    };
  });

  applied.push({ version: 999, name: "future" });
  await assert.rejects(database.initialize(), { code: "DATABASE_SCHEMA_TOO_NEW" });
  assert.deepEqual(calls, ["lock", "create:birdbox_schema_migrations", "verify:birdbox_schema_migrations", "unlock"]);
  calls.length = 0;
  applied.length = 0;
  await Promise.all([database.initialize(), database.initialize()]);
  assert.deepEqual(calls, [
    "lock", "create:birdbox_schema_migrations", "verify:birdbox_schema_migrations",
    "create:birdbox_state", "verify:birdbox_state", "record:1",
    "create:birdbox_audit_events", "verify:birdbox_audit_events", "record:2", "unlock",
  ]);
});

test("migration gaps and duplicate versions never trigger automatic repair or new application DDL", async () => {
  const { migrateMySqlSchema } = await import("../src/mysql-schema.js");
  const metadata = migrationTableMetadata();
  const first = { version: 1, name: "initial_state_store" };
  const second = { version: 2, name: "persistent_audit_events" };
  for (const history of [[second], [first, first], [second, first], [{ ...first, name: "unknown" }]]) {
    const connection = {
      async query(sql) {
        if (sql.startsWith("SELECT version")) return [history];
        assert.match(sql, /CREATE TABLE IF NOT EXISTS birdbox_schema_migrations/);
        return [[]];
      },
      async execute(sql) {
        if (sql.includes("information_schema.TABLES")) return [metadata.tables];
        if (sql.includes("information_schema.COLUMNS")) return [metadata.columns];
        assert.match(sql, /information_schema.STATISTICS/);
        return [metadata.indexes];
      },
    };
    await assert.rejects(migrateMySqlSchema(connection), { code: "DATABASE_SCHEMA_INVALID" });
  }
});
