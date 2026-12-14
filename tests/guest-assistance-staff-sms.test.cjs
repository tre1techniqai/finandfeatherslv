"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const crypto = require("node:crypto");
const ts = require("typescript");

const SOURCE = path.resolve(__dirname, "../src/app/api/twilio/guest-assistance/route.ts");
const SECRET = "s".repeat(40);
const FROM = "+17025550123";
const RESTAURANT = "+17255550111";
const STAFF = "+17025550199";
const SID = `SM${"a".repeat(32)}`;
const OUTBOUND_SID = `SM${"b".repeat(32)}`;
const RESERVATION_ID = "11111111-2222-4333-8444-555555555555";
const ALERT_ID = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
const CREATED = "2026-12-11T20:00:00.000Z";

function buildHarness(options = {}) {
  const calls = { fetched: 0, sent: [], insert: 0, queries: [] };
  const alert = { id: ALERT_ID, reservation_request_id: RESERVATION_ID, alert_status: "open" };
  const identity = {
    from: FROM, to: RESTAURANT, direction: "inbound", dateCreated: new Date(CREATED),
    body: "Can someone call me about my reservation?",
    ...options.message,
  };
  const twilioClient = {
    messages: Object.assign(
      (sid) => ({ fetch: async () => { assert.equal(sid, SID); calls.fetched++; return identity; } }),
      { create: async (args) => {
        calls.sent.push(args);
        if (options.sendError) throw new Error("Simulated uncertain submission");
        return { sid: options.outboundSid ?? OUTBOUND_SID };
      } }
    ),
  };
  function makeQuery(table) {
    let kind = "select";
    let inserted = null;
    const filters = {};
    const q = {
      select: () => q,
      eq: (key, value) => { filters[key] = value; return q; },
      insert: (value) => { kind = "insert"; inserted = value; calls.insert++; return q; },
      maybeSingle: async () => {
        calls.queries.push({ table, kind, filters: { ...filters } });
        if (table === "reservation_guest_assistance_alerts") {
          return { data: options.existing ? alert : null, error: null };
        }
        if (table === "reservation_conversation_ownership") {
          return { data: { reservation_request_id: RESERVATION_ID, guest_phone: FROM, restaurant_phone: RESTAURANT }, error: null };
        }
        if (table === "reservation_requests") {
          return { data: {
            id: RESERVATION_ID, customer_phone: FROM,
            customer_name: "Guest Test", reservation_reference: "FF-261214-001", created_at: CREATED,
          }, error: null };
        }
        throw new Error(`Unexpected table ${table}`);
      },
      single: async () => {
        calls.queries.push({ table, kind, inserted });
        assert.equal(table, "reservation_guest_assistance_alerts");
        assert.equal(inserted.twilio_message_sid, SID);
        assert.equal(inserted.reservation_request_id, RESERVATION_ID);
        return { data: alert, error: null };
      },
    };
    return q;
  }
  const supabase = { from: makeQuery };
  const customRequire = (name) => {
    if (name === "node:crypto") return crypto;
    if (name === "next/server") return {
      NextResponse: { json: (data, init = {}) => ({ status: init.status ?? 200, json: async () => data }) },
    };
    if (name === "@supabase/supabase-js") return { createClient: () => supabase };
    if (name === "twilio") return { default: () => twilioClient, __esModule: true };
    throw new Error(`Unexpected module import: ${name}`);
  };
  const source = fs.readFileSync(SOURCE, "utf8");
  const compiled = ts.transpileModule(source, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, esModuleInterop: true },
    fileName: SOURCE,
  }).outputText;
  const module = { exports: {} };
  const env = {
    RESERVATION_STUDIO_ROUTER_SECRET: SECRET,
    SUPABASE_URL: "https://example.supabase.co",
    SUPABASE_SERVICE_ROLE_KEY: "test-only",
    TWILIO_FROM_NUMBER: RESTAURANT,
    TWILIO_ACCOUNT_SID: `AC${"c".repeat(32)}`,
    TWILIO_AUTH_TOKEN: "test-token",
    RESERVATION_DEPOSIT_STAFF_ALERT_PHONE: options.staffPhone ?? STAFF,
    RESERVATION_GUEST_ASSISTANCE_STAFF_SMS_ENABLED: options.enabled === false ? "false" : "true",
  };
  vm.runInNewContext(compiled, {
    module, exports: module.exports, require: customRequire,
    process: { env }, Buffer, URL, Date, console,
  }, { filename: SOURCE });

  async function request(messageSid = SID) {
    const body = JSON.stringify({ from: FROM, to: RESTAURANT, messageSid });
    const timestamp = String(Math.floor(Date.now() / 1000));
    const signature = crypto.createHmac("sha256", SECRET).update(`${timestamp}.${body}`).digest("hex");
    const response = await module.exports.POST({
      headers: { get(name) { return ({
        "content-type": "application/json", "content-length": String(Buffer.byteLength(body)),
        "x-ff-timestamp": timestamp, "x-ff-signature": signature,
      })[name] ?? null; } },
      text: async () => body,
    });
    return { status: response.status, data: await response.json() };
  }
  return { request, calls };
}

test("new verified assistance alert submits one staff SMS with verified details", async () => {
  const h = buildHarness();
  const result = await h.request();
  assert.equal(result.status, 201);
  assert.equal(result.data.alertRecorded, true);
  assert.equal(result.data.duplicate, false);
  assert.equal(result.data.staffSms, "accepted");
  assert.equal(h.calls.fetched, 1);
  assert.equal(h.calls.insert, 1);
  assert.equal(h.calls.sent.length, 1);
  assert.equal(h.calls.sent[0].from, RESTAURANT);
  assert.equal(h.calls.sent[0].to, STAFF);
  assert.match(h.calls.sent[0].body, /Guest Test/);
  assert.match(h.calls.sent[0].body, /FF-261214-001/);
  assert.match(h.calls.sent[0].body, /Can someone call me/);
});

test("existing alert does not send SMS or create another alert", async () => {
  const h = buildHarness({ existing: true });
  const result = await h.request();
  assert.equal(result.status, 200);
  assert.equal(result.data.duplicate, true);
  assert.equal(h.calls.insert, 0);
  assert.equal(h.calls.sent.length, 0);
});

test("disabled flag keeps alert but does not send SMS", async () => {
  const h = buildHarness({ enabled: false });
  const result = await h.request();
  assert.equal(result.status, 201);
  assert.equal(result.data.staffSms, "disabled");
  assert.equal(h.calls.insert, 1);
  assert.equal(h.calls.sent.length, 0);
});

test("invalid staff recipient keeps alert but blocks SMS", async () => {
  const h = buildHarness({ staffPhone: "7025550199" });
  const result = await h.request();
  assert.equal(result.status, 201);
  assert.equal(result.data.staffSms, "not_configured");
  assert.equal(h.calls.sent.length, 0);
});

test("uncertain Twilio send does not retry automatically", async () => {
  const h = buildHarness({ sendError: true });
  const result = await h.request();
  assert.equal(result.status, 201);
  assert.equal(result.data.staffSms, "uncertain");
  assert.equal(h.calls.sent.length, 1);
  assert.equal(h.calls.insert, 1);
});

test("wrong inbound phone pair is rejected before alert insertion and send", async () => {
  const h = buildHarness({ message: { from: "+17025550000" } });
  const result = await h.request();
  assert.equal(result.status, 409);
  assert.equal(h.calls.insert, 0);
  assert.equal(h.calls.sent.length, 0);
});

test("wrong inbound direction is rejected before alert insertion and send", async () => {
  const h = buildHarness({ message: { direction: "outbound-api" } });
  const result = await h.request();
  assert.equal(result.status, 409);
  assert.equal(h.calls.insert, 0);
  assert.equal(h.calls.sent.length, 0);
});
