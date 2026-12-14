"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");

const {
  handler
} = require("../twilio/functions/process-alternative-reply.js");

const FROM = "+17025550123";
const MESSAGE_SID = `SM${"b".repeat(32)}`;

const context = {
  SUPABASE_URL: "https://example.supabase.co",
  SUPABASE_SERVICE_ROLE_KEY: "local-test-key",
};

async function classify(body, dbOutcome = "no_active_offer") {
  const oldFetch = global.fetch;

  global.fetch = async (url, options) => {
    assert.equal(
      url,
      "https://example.supabase.co/rest/v1/rpc/record_reservation_alternative_reply"
    );

    assert.equal(options.method, "POST");

    const payload = JSON.parse(options.body);

    assert.equal(payload.p_customer_phone, FROM);
    assert.equal(payload.p_inbound_message_sid, MESSAGE_SID);
    assert.equal(payload.p_reply, body.slice(0, 100));

    return {
      ok: true,
      status: 200,
      json: async () => [{
        outcome: dbOutcome
      }]
    };
  };

  try {
    return await new Promise((resolve, reject) => {
      Promise.resolve(
        handler(
          context,
          {
            From: FROM,
            Body: body,
            MessageSid: MESSAGE_SID
          },
          (error, result) => {
            if (error) reject(error);
            else resolve(result);
          }
        )
      ).catch(reject);
    });
  } finally {
    global.fetch = oldFetch;
  }
}

test("unstructured guest text is a general message", async () => {
  const result = await classify("Thank you very much");

  assert.equal(result.route, "handled");
  assert.equal(result.outcome, "GENERAL_MESSAGE");
});

test("questions retain existing assistance routing", async () => {
  const result = await classify(
    "Can someone call me about my reservation?"
  );

  assert.equal(result.route, "assistance");
  assert.equal(result.outcome, "GUEST_ASSISTANCE_REQUIRED");
});

test("STOP is never routed to guest assistance", async () => {
  const result = await classify("STOP");

  assert.equal(result.route, "handled");
  assert.equal(result.outcome, "MESSAGING_CONTROL_COMMAND");
});

test("HELP remains a messaging control command", async () => {
  const result = await classify("HELP");

  assert.equal(result.route, "handled");
  assert.equal(result.outcome, "MESSAGING_CONTROL_COMMAND");
});

test("START remains a messaging control command", async () => {
  const result = await classify("START");

  assert.equal(result.route, "handled");
  assert.equal(result.outcome, "MESSAGING_CONTROL_COMMAND");
});

test("deposit email remains with the deposit email processor", async () => {
  const result = await classify(
    "Never received. guest@example.com"
  );

  assert.equal(result.route, "handled");
  assert.equal(result.outcome, "DEPOSIT_EMAIL_CANDIDATE");
});

test("recently accepted courtesy reply becomes general message", async () => {
  const result = await classify(
    "Thank you very much",
    "recently_accepted"
  );

  assert.equal(result.route, "handled");
  assert.equal(result.outcome, "GENERAL_MESSAGE");
  assert.equal(result.previousOutcome, "recently_accepted");
});

test("free-form note after accepted alternative requires attention", async () => {
  const result = await classify(
    "I also need a high chair",
    "recently_accepted"
  );

  assert.equal(result.route, "handled");
  assert.equal(result.outcome, "GENERAL_MESSAGE");
  assert.equal(result.previousOutcome, "recently_accepted");
});

test("repeated numeric selection remains suppressed", async () => {
  const result = await classify("1", "recently_accepted");

  assert.equal(result.route, "handled");
  assert.equal(result.outcome, "recently_accepted");
});

test("orphaned numeric reply remains suppressed", async () => {
  const result = await classify("2");

  assert.equal(result.route, "handled");
  assert.equal(result.outcome, "no_active_offer");
});

test("accepted alternative time remains unchanged", async () => {
  const result = await classify("1", "accepted");

  assert.equal(result.route, "handled");
  assert.equal(result.outcome, "accepted");
});

test("standalone PAID reaches the existing general routing path", async () => {
  const result = await classify("PAID");

  assert.equal(result.route, "handled");
  assert.equal(result.outcome, "GENERAL_MESSAGE");
});