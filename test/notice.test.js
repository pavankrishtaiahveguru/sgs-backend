const { test } = require("node:test");
const assert = require("node:assert/strict");
const pool = require("../src/config/database");
const noticeRepository = require("../src/repositories/noticeRepository");
const noticeService = require("../src/services/noticeService");
const {
  saveNoticeSchema,
  noticeStatusSchema,
} = require("../src/validators/noticeValidators");

function stub(t, target, replacements) {
  const originals = {};
  for (const [key, value] of Object.entries(replacements)) {
    originals[key] = target[key];
    target[key] = value;
  }
  t.after(() => Object.assign(target, originals));
}

test("validator trims content, defaults the title and allows up to four points", () => {
  const parsed = saveNoticeSchema.parse({
    points: [{ content: "  Verify address " }],
  });
  assert.equal(parsed.title, "IMPORTANT NOTICE");
  assert.deepEqual(parsed.points, [{ content: "Verify address", is_enabled: true }]);
  assert.equal(saveNoticeSchema.safeParse({ points: [] }).success, true);
  const four = Array.from({ length: 4 }, (_, i) => ({ content: `p${i}` }));
  assert.equal(saveNoticeSchema.safeParse({ points: four }).success, true);
});

test("validator rejects a fifth point, blank text, overlong text and bad status", () => {
  const five = Array.from({ length: 5 }, (_, i) => ({ content: `p${i}` }));
  assert.equal(saveNoticeSchema.safeParse({ points: five }).success, false);
  assert.equal(saveNoticeSchema.safeParse({ points: [{ content: "   " }] }).success, false);
  assert.equal(
    saveNoticeSchema.safeParse({ points: [{ content: "x".repeat(301) }] }).success,
    false,
  );
  assert.equal(noticeStatusSchema.safeParse({ is_enabled: "yes" }).success, false);
  assert.equal(noticeStatusSchema.safeParse({ is_enabled: true }).success, true);
});

test("public notice is null when disabled, missing or without enabled points", async (t) => {
  let result = null;
  stub(t, noticeRepository, { getActiveNotice: async () => result });
  assert.equal(await noticeService.getPublicNotice(), null);
  result = { id: "n", title: "T", version: 1, points: [] };
  assert.equal(await noticeService.getPublicNotice(), null);
});

test("public notice exposes only id, title, version and point text", async (t) => {
  stub(t, noticeRepository, {
    getActiveNotice: async () => ({
      id: "n1",
      title: "IMPORTANT NOTICE",
      version: 3,
      created_at: "x",
      points: [{ id: "p", content: "One", display_order: 1, is_enabled: true }],
    }),
  });
  assert.deepEqual(await noticeService.getPublicNotice(), {
    id: "n1",
    title: "IMPORTANT NOTICE",
    version: 3,
    points: ["One"],
  });
});

test("admin notice defaults to disabled and empty when nothing is saved", async (t) => {
  stub(t, noticeRepository, { getNotice: async () => null });
  const notice = await noticeService.getAdminNotice();
  assert.equal(notice.is_enabled, false);
  assert.deepEqual(notice.points, []);
});

test("cannot enable a notice without an enabled point", async (t) => {
  let enabledCalled = false;
  stub(t, noticeRepository, {
    getNotice: async () => ({
      id: "n",
      title: "T",
      is_enabled: false,
      version: 1,
      points: [{ id: "p", content: "x", display_order: 1, is_enabled: false }],
    }),
    setEnabled: async () => {
      enabledCalled = true;
    },
  });
  await assert.rejects(noticeService.setStatus(true), { statusCode: 400 });
  assert.equal(enabledCalled, false);
});

test("turning a notice off is always allowed", async (t) => {
  let value;
  stub(t, noticeRepository, {
    getNotice: async () => null,
    setEnabled: async (v) => {
      value = v;
    },
  });
  await noticeService.setStatus(false);
  assert.equal(value, false);
});

test("saving replaces points in order inside one transaction", async (t) => {
  const statements = [];
  const client = {
    async query(sql, params = []) {
      const statement = sql.replace(/\s+/g, " ").trim();
      statements.push({ statement, params });
      if (statement.startsWith("INSERT INTO important_notices ")) {
        return { rows: [{ id: "n1" }] };
      }
      if (statement.includes("FROM important_notices WHERE singleton")) {
        return { rows: [{ id: "n1", title: "T", is_enabled: false, version: 2 }] };
      }
      return { rows: [] };
    },
    release() {
      statements.push({ statement: "RELEASE", params: [] });
    },
  };
  stub(t, pool, { connect: async () => client });

  await noticeRepository.saveNotice({
    title: "T",
    points: [
      { content: "First", is_enabled: true },
      { content: "Second", is_enabled: false },
    ],
  });

  const text = statements.map((s) => s.statement);
  assert.equal(text[0], "BEGIN");
  assert.ok(text.includes("COMMIT"));
  assert.equal(text.at(-1), "RELEASE");
  const inserts = statements.filter((s) =>
    s.statement.startsWith("INSERT INTO important_notice_points"),
  );
  assert.deepEqual(inserts.map((s) => s.params), [
    ["n1", "First", 1, true],
    ["n1", "Second", 2, false],
  ]);
  assert.match(
    statements.find((s) => s.statement.startsWith("INSERT INTO important_notices ")).statement,
    /version = important_notices\.version \+ 1/,
  );
});

test("a failed save rolls back and releases the connection", async (t) => {
  const log = [];
  const client = {
    async query(sql) {
      const statement = sql.replace(/\s+/g, " ").trim();
      log.push(statement);
      if (statement.startsWith("INSERT INTO important_notices ")) {
        throw new Error("boom");
      }
      return { rows: [] };
    },
    release: () => log.push("RELEASE"),
  };
  stub(t, pool, { connect: async () => client });
  await assert.rejects(noticeRepository.saveNotice({ title: "T", points: [] }), /boom/);
  assert.ok(log.includes("ROLLBACK"));
  assert.equal(log.at(-1), "RELEASE");
});

test("public active query only reads enabled notices and enabled points", async (t) => {
  const statements = [];
  stub(t, pool, {
    query: async (sql) => {
      statements.push(sql.replace(/\s+/g, " ").trim());
      return { rows: statements.length === 1 ? [{ id: "n1" }] : [] };
    },
  });
  await noticeRepository.getActiveNotice();
  assert.match(statements[0], /is_enabled = TRUE/);
  assert.match(statements[1], /AND is_enabled = TRUE/);
});
