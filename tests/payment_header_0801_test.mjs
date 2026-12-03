// 0.80.1: payment-header decode accepts standard base64, base64url, optional padding and
// ASCII whitespace; invalid input is still rejected with a specific reason (fail closed).
import { test } from "node:test";
import assert from "node:assert/strict";
import { decodePaymentHeader, inspectPaymentHeader, paymentHeaderError, VERSION } from "../worker/src/lib.js";

test("0.80.1 version", () => assert.equal(VERSION, "0.80.1"));

// Include characters that encode to + and / in standard base64 so the URL-safe form actually differs.
const PAYLOAD = {
  x402Version: 2,
  accepted: { scheme: "exact", network: "eip155:8453", amount: "9000000", asset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", payTo: "0x37cfCC8a29e9ff9458902B29E31E42dc7B718674" },
  payload: { signature: "0x" + "ee".repeat(65), authorization: { from: "0x" + "11".repeat(20), to: "0x37cfCC8a29e9ff9458902B29E31E42dc7B718674", value: "9000000", validAfter: "0", validBefore: "9999999999", nonce: "0x" + "ff".repeat(32) }, note: ">>>>>>????<<" },
};
const JSON_TEXT = JSON.stringify(PAYLOAD);
const STD = Buffer.from(JSON_TEXT, "utf8").toString("base64");
const URL_SAFE = Buffer.from(JSON_TEXT, "utf8").toString("base64url");
const UNPADDED = STD.replace(/=+$/, "");

test("0.80.1: fixture uses + or / so base64url is a different string", () => {
  assert.ok(/[+\/]/.test(STD), STD.slice(0, 40));
  assert.notEqual(STD.replace(/=+$/, ""), URL_SAFE);
  assert.match(URL_SAFE, /[-_]/);
});

function assertAccepted(label, value) {
  const r = inspectPaymentHeader(value);
  assert.equal(r.ok, true, label + " " + (r.error || ""));
  assert.deepEqual(r.payload, PAYLOAD);
  assert.deepEqual(decodePaymentHeader(value), PAYLOAD);
  assert.equal(paymentHeaderError(value), "");
}

function assertRejected(label, value, error) {
  const r = inspectPaymentHeader(value);
  assert.equal(r.ok, false, label + " unexpectedly accepted");
  assert.equal(decodePaymentHeader(value), null, label + " must not return a payload");
  assert.match(r.error, error, label + " error: " + r.error);
  assert.equal(paymentHeaderError(value), r.error);
  assert.ok(r.error.length <= 160, "must fit analytics blob17");
}

test("0.80.1: accepted encodings: standard base64, unpadded, base64url, whitespace", () => {
  assertAccepted("padded", STD);
  assertAccepted("unpadded", UNPADDED);
  assertAccepted("base64url", URL_SAFE);
  assertAccepted("base64url with padding", URL_SAFE + "=".repeat((4 - (URL_SAFE.length % 4)) % 4));
  assertAccepted("outer trim", "  \t" + STD + "\n");
  const mid = STD.slice(0, 40) + "\n" + STD.slice(40, 80) + " " + STD.slice(80);
  assertAccepted("newlines and spaces inside", mid);
});

test("0.80.1: invalid input is rejected with a specific reason and no payload", () => {
  assertRejected("empty", "", /empty/);
  assertRejected("whitespace only", "   \n", /empty/);
  assertRejected("raw JSON object", JSON_TEXT, /raw JSON/);
  assertRejected("raw JSON array", "[1]", /raw JSON/);
  assertRejected("garbage X-PAYMENT (punctuated)", "not-a-payment!", /not valid base64 or base64url/);
  assertRejected("word garbage is coincidentally decodable base64 of non-JSON", "garbage", /decoded from base64 but is not JSON/);
  assertRejected("not base64 json", "not base64 json", /not valid base64 or base64url/);
  assertRejected("literal placeholder", "<payload>", /not valid base64 or base64url/);
  const notJson = Buffer.from("this is not json", "utf8").toString("base64");
  assertRejected("base64 of non-JSON", notJson, /decoded from base64 but is not JSON/);
  const requiredOnly = Buffer.from(JSON.stringify({ x402Version: 2, accepts: [{ scheme: "exact" }] }), "utf8").toString("base64");
  assertRejected("PAYMENT-REQUIRED shape (no payload field)", requiredOnly, /missing payload field/);
  const payloadNull = Buffer.from(JSON.stringify({ x402Version: 2, payload: null }), "utf8").toString("base64");
  assertRejected("payload is null", payloadNull, /missing payload field/);
  assertRejected("one leftover base64 char", "A", /not valid base64 or base64url/);
});
