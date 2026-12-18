#!/usr/bin/env node
// A restored conversation must pass the client's AG-UI validation as a whole:
// malformed rows and tool results without their call are dropped.
import assert from "node:assert/strict";
import { MessagesSnapshotEventSchema } from "@ag-ui/core";
import { snapshotMessages } from "../src/runtime/inline.mjs";

const call = { id: "call-1", type: "function", function: { name: "request_course_intake", arguments: "{}" } };
const stored = [
  { id: "u1", role: "user", content: "hello" },
  { id: "a1", role: "assistant", content: "", toolCalls: [call] },
  { id: "t1", role: "tool", content: "{}", toolCallId: "call-1" },
  { id: "t2", role: "tool", content: "{}", toolCallId: 17 },
  { id: "t3", role: "tool", content: "{}", toolCallId: "call-unknown" },
  { id: 5, role: "user", content: "numeric id" },
  { id: "x1", role: "nonsense", content: "?" },
  { id: "u2", role: "user", content: "still here" },
];
assert.equal(MessagesSnapshotEventSchema.safeParse({ type: "MESSAGES_SNAPSHOT", messages: stored }).success, false, "the raw rows would be rejected");
const kept = snapshotMessages(stored);
assert.deepEqual(kept.map((message) => message.id), ["u1", "a1", "t1", "u2"]);
assert.equal(MessagesSnapshotEventSchema.safeParse({ type: "MESSAGES_SNAPSHOT", messages: kept }).success, true);
process.stdout.write("[snapshot-messages.unit] ALL CHECKS PASSED\n");
